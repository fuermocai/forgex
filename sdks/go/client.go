// Package forgex provides a Go client for the local ForgeX stdio JSONL RPC
// interface. It starts the ForgeX CLI as a child process and does not
// reimplement the Agent runtime.
package forgex

import (
	"bufio"
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"
	"os/exec"
	"strings"
	"sync"
	"sync/atomic"
	"time"
)

const ProtocolVersion = 1

const maxClientRequestBytes = 1_048_576

const maxServerRecordBytes = 64 * 1024 * 1024

// Options controls the local forgex rpc subprocess.
type Options struct {
	// Command is the executable and its initial arguments. The default is
	// ["forgex", "rpc"]. RPC flags such as --config are appended automatically.
	Command []string
	Dir     string

	ConfigPath     string
	SessionID      string
	PermissionMode string
	PlanMode       bool

	// Env overlays the current process environment.
	Env map[string]string

	// StartupTimeout defaults to 30 seconds.
	StartupTimeout time.Duration
}

// Ready describes the RPC server's initial handshake.
type Ready struct {
	Type            string   `json:"type"`
	ProtocolVersion int      `json:"protocolVersion"`
	ForgeXVersion   string   `json:"forgeXVersion"`
	WorkspaceRoot   string   `json:"workspaceRoot"`
	SessionID       string   `json:"sessionId"`
	Capabilities    []string `json:"capabilities"`
}

// RPCError is an error returned by the ForgeX RPC server.
type RPCError struct {
	Code      string `json:"code"`
	Message   string `json:"message"`
	Retryable bool   `json:"retryable,omitempty"`
}

func (e *RPCError) Error() string {
	if e == nil {
		return "ForgeX RPC failed"
	}
	if e.Code == "" {
		return e.Message
	}
	return e.Code + ": " + e.Message
}

// ServerMessage is an event or server notification. Event and Request retain
// their JSON representation so this SDK can support Agent event variants
// without duplicating the TypeScript event type definitions.
type ServerMessage struct {
	Type      string          `json:"type"`
	Sequence  uint64          `json:"sequence,omitempty"`
	RunID     string          `json:"runId,omitempty"`
	Event     json.RawMessage `json:"event,omitempty"`
	Request   json.RawMessage `json:"request,omitempty"`
	TimeoutMS int             `json:"timeoutMs,omitempty"`
	ID        *string         `json:"id,omitempty"`
	OK        *bool           `json:"ok,omitempty"`
	Result    json.RawMessage `json:"result,omitempty"`
	Error     *RPCError       `json:"error,omitempty"`
}

// State is the active Agent session state returned by get_state and related
// methods.
type State struct {
	WorkspaceRoot string `json:"workspaceRoot"`
	SessionID     string `json:"sessionId"`
	Model         string `json:"model"`
	ModelID       string `json:"modelId,omitempty"`
	ModelRole     string `json:"modelRole,omitempty"`
	PlanMode      bool   `json:"planMode"`
	Busy          bool   `json:"busy"`
	RunID         string `json:"runId,omitempty"`
}

// RunResult is the result of a single Agent turn. Result contains the
// serialized Agent result object.
type RunResult struct {
	RunID  string          `json:"runId"`
	Result json.RawMessage `json:"result"`
}

type PingResult struct {
	ProtocolVersion int `json:"protocolVersion"`
}

type AbortResult struct {
	Aborted bool   `json:"aborted"`
	RunID   string `json:"runId,omitempty"`
}

type RemovedResult struct {
	Removed bool `json:"removed"`
}

type DeletedResult struct {
	Deleted bool `json:"deleted"`
}

type ApprovalResponse struct {
	Accepted bool `json:"accepted"`
}

type rpcResponse struct {
	OK     bool            `json:"ok"`
	Result json.RawMessage `json:"result"`
	Error  *RPCError       `json:"error"`
}

type requestResult struct {
	response rpcResponse
	err      error
}

type startupResult struct {
	ready Ready
	err   error
}

// Client owns one forgex rpc subprocess. Start it with NewClient and close it
// when the session is finished.
type Client struct {
	cmd   *exec.Cmd
	stdin io.WriteCloser
	stdout io.ReadCloser

	writeMu sync.Mutex
	mu        sync.Mutex
	pending   map[string]chan requestResult
	seq       atomic.Uint64
	ready     Ready
	started   atomic.Bool
	closed    atomic.Bool
	done      chan struct{}
	closeOnce sync.Once
	closeErr  error

	events *eventStream
}

// NewClient starts forgex rpc and waits for its ready handshake.
func NewClient(ctx context.Context, options Options) (*Client, error) {
	if ctx == nil {
		return nil, errors.New("RPC context must not be nil")
	}
	args, err := buildCommand(options)
	if err != nil {
		return nil, err
	}

	cmd := exec.Command(args[0], args[1:]...)
	cmd.Dir = options.Dir
	if options.Env != nil {
		cmd.Env = mergeEnvironment(options.Env)
	}
	cmd.Stderr = os.Stderr

	stdin, err := cmd.StdinPipe()
	if err != nil {
		return nil, fmt.Errorf("open ForgeX RPC stdin: %w", err)
	}
	stdout, err := cmd.StdoutPipe()
	if err != nil {
		_ = stdin.Close()
		return nil, fmt.Errorf("open ForgeX RPC stdout: %w", err)
	}
	if err := cmd.Start(); err != nil {
		_ = stdin.Close()
		_ = stdout.Close()
		return nil, fmt.Errorf("start ForgeX RPC: %w", err)
	}

	client := &Client{
		cmd:     cmd,
		stdin:   stdin,
		stdout:  stdout,
		pending: make(map[string]chan requestResult),
		done:    make(chan struct{}),
		events:  newEventStream(),
	}
	client.started.Store(true)
	readyCh := make(chan startupResult, 1)
	go client.readLoop(readyCh)

	timeout := options.StartupTimeout
	if timeout <= 0 {
		timeout = 30 * time.Second
	}
	startCtx, cancel := context.WithTimeout(ctx, timeout)
	defer cancel()

	select {
	case result := <-readyCh:
		if result.err != nil {
			_ = client.Close()
			return nil, result.err
		}
		if result.ready.ProtocolVersion != ProtocolVersion {
			_ = cmd.Process.Kill()
			select {
			case <-client.done:
			case <-time.After(2 * time.Second):
			}
			return nil, fmt.Errorf("unsupported ForgeX RPC protocol version %d (client supports %d)", result.ready.ProtocolVersion, ProtocolVersion)
		}
		client.ready = result.ready
		return client, nil
	case <-startCtx.Done():
		_ = cmd.Process.Kill()
		select {
		case <-client.done:
		case <-time.After(2 * time.Second):
		}
		return nil, startCtx.Err()
	}
}

// Ready returns the server handshake received during NewClient.
func (c *Client) Ready() Ready {
	return c.ready
}

// Events returns a stream of Agent events, approval requests, and server
// notifications. Consume this channel while a run is active. Events are queued
// until a consumer is ready, so slow event processing does not block RPC
// responses on the child process's stdout pipe.
func (c *Client) Events() <-chan ServerMessage {
	return c.events.out
}

// Call invokes an RPC method and decodes its result into result. Pass nil when
// the response body is not needed. Most callers should use the typed helpers.
func (c *Client) Call(ctx context.Context, method string, params any, result any) error {
	raw, err := c.callRaw(ctx, method, params)
	if err != nil {
		return err
	}
	if result == nil || len(raw) == 0 || bytes.Equal(raw, []byte("null")) {
		return nil
	}
	if err := json.Unmarshal(raw, result); err != nil {
		return fmt.Errorf("decode ForgeX RPC %s result: %w", method, err)
	}
	return nil
}

func (c *Client) callRaw(ctx context.Context, method string, params any) (json.RawMessage, error) {
	if ctx == nil {
		return nil, errors.New("RPC context must not be nil")
	}
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	if !c.started.Load() || c.closed.Load() {
		return nil, errors.New("ForgeX RPC client is not running")
	}
	if method == "" {
		return nil, errors.New("RPC method must not be empty")
	}
	if params == nil {
		params = map[string]any{}
	}
	id := fmt.Sprintf("go-%d", c.seq.Add(1))
	responseCh := make(chan requestResult, 1)

	c.mu.Lock()
	select {
	case <-c.done:
		c.mu.Unlock()
		return nil, errors.New("ForgeX RPC process has exited")
	default:
	}
	c.pending[id] = responseCh
	c.mu.Unlock()

	frame := struct {
		Type   string `json:"type"`
		ID     string `json:"id"`
		Method string `json:"method"`
		Params any    `json:"params"`
	}{Type: "request", ID: id, Method: method, Params: params}
	encoded, err := json.Marshal(frame)
	if err == nil && len(encoded) > maxClientRequestBytes {
		err = fmt.Errorf("ForgeX RPC request exceeds %d bytes", maxClientRequestBytes)
	}
	if err == nil {
		encoded = append(encoded, '\n')
		c.writeMu.Lock()
		for len(encoded) > 0 && err == nil {
			var n int
			n, err = c.stdin.Write(encoded)
			encoded = encoded[n:]
			if n == 0 && err == nil {
				err = io.ErrShortWrite
			}
		}
		c.writeMu.Unlock()
	}
	if err != nil {
		c.removePending(id)
		return nil, fmt.Errorf("write ForgeX RPC request: %w", err)
	}

	select {
	case result := <-responseCh:
		if result.err != nil {
			return nil, result.err
		}
		if !result.response.OK {
			if result.response.Error != nil {
				return nil, result.response.Error
			}
			return nil, errors.New("ForgeX RPC request failed")
		}
		return result.response.Result, nil
	case <-ctx.Done():
		c.removePending(id)
		return nil, ctx.Err()
	case <-c.done:
		select {
		case result := <-responseCh:
			if result.err != nil {
				return nil, result.err
			}
			if !result.response.OK {
				if result.response.Error != nil {
					return nil, result.response.Error
				}
				return nil, errors.New("ForgeX RPC request failed")
			}
			return result.response.Result, nil
		default:
			return nil, errors.New("ForgeX RPC process has exited")
		}
	}
}

func (c *Client) removePending(id string) {
	c.mu.Lock()
	delete(c.pending, id)
	c.mu.Unlock()
}

func (c *Client) readLoop(readyCh chan<- startupResult) {
	reader := bufio.NewReader(c.stdout)
	readyReceived := false
	var readErr error

	for {
		line, err := readRecord(reader)
		if err != nil {
			if !errors.Is(err, io.EOF) {
				readErr = err
			}
			break
		}
		if len(bytes.TrimSpace(line)) == 0 {
			continue
		}
		var message ServerMessage
		if err := json.Unmarshal(line, &message); err != nil {
			readErr = fmt.Errorf("decode ForgeX RPC JSONL record: %w", err)
			break
		}

		switch message.Type {
		case "ready":
			var ready Ready
			if err := json.Unmarshal(line, &ready); err != nil {
				readErr = fmt.Errorf("decode ForgeX RPC ready message: %w", err)
				break
			}
			if readyReceived {
				readErr = errors.New("ForgeX RPC sent more than one ready message")
				break
			}
			c.ready = ready
			readyReceived = true
			readyCh <- startupResult{ready: ready}
		case "response":
			if message.ID == nil {
				c.events.push(message)
				continue
			}
			var response rpcResponse
			if err := json.Unmarshal(line, &response); err != nil {
				c.events.push(message)
				continue
			}
			c.mu.Lock()
			channel := c.pending[*message.ID]
			delete(c.pending, *message.ID)
			c.mu.Unlock()
			if channel != nil {
				channel <- requestResult{response: response}
			} else {
				c.events.push(message)
			}
		default:
			c.events.push(message)
		}
		if readErr != nil {
			break
		}
	}

	if readErr != nil {
		_ = c.cmd.Process.Kill()
	}
	waitErr := c.cmd.Wait()
	_ = c.stdout.Close()
	_ = c.stdin.Close()

	terminalErr := readErr
	if terminalErr == nil && waitErr != nil {
		terminalErr = fmt.Errorf("ForgeX RPC process exited: %w", waitErr)
	}
	if terminalErr == nil {
		terminalErr = errors.New("ForgeX RPC process closed")
	}
	if !readyReceived {
		c.finish(terminalErr)
		readyCh <- startupResult{err: terminalErr}
		return
	}
	c.finish(terminalErr)
}

func readRecord(reader *bufio.Reader) ([]byte, error) {
	var record []byte
	for {
		part, err := reader.ReadSlice('\n')
		if len(record)+len(part) > maxServerRecordBytes {
			return nil, fmt.Errorf("ForgeX RPC record exceeds %d bytes", maxServerRecordBytes)
		}
		record = append(record, part...)
		if err == nil {
			if len(record) > 0 && record[len(record)-1] == '\n' {
				record = record[:len(record)-1]
			}
			if len(record) > 0 && record[len(record)-1] == '\r' {
				record = record[:len(record)-1]
			}
			return record, nil
		}
		if errors.Is(err, bufio.ErrBufferFull) {
			continue
		}
		if errors.Is(err, io.EOF) && len(record) > 0 {
			return record, nil
		}
		return nil, err
	}
}

func (c *Client) finish(err error) {
	c.closed.Store(true)
	c.mu.Lock()
	pending := c.pending
	c.pending = make(map[string]chan requestResult)
	c.mu.Unlock()
	for _, channel := range pending {
		channel <- requestResult{err: err}
	}
	close(c.done)
	c.events.close()
}

// Ping checks that the RPC server is responsive.
func (c *Client) Ping(ctx context.Context) (PingResult, error) {
	var result PingResult
	err := c.Call(ctx, "ping", nil, &result)
	return result, err
}

// GetState returns the active Agent state.
func (c *Client) GetState(ctx context.Context) (State, error) {
	var result State
	err := c.Call(ctx, "get_state", nil, &result)
	return result, err
}

// Run starts a single Agent conversation turn. If ctx is canceled or reaches
// its deadline, the client requests that the active run be aborted.
func (c *Client) Run(ctx context.Context, message string) (RunResult, error) {
	var result RunResult
	if ctx == nil {
		return result, errors.New("RPC context must not be nil")
	}
	if err := ctx.Err(); err != nil {
		return result, err
	}
	err := c.Call(ctx, "run", map[string]any{"message": message}, &result)
	if errors.Is(err, context.Canceled) || errors.Is(err, context.DeadlineExceeded) {
		abortCtx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
		defer cancel()
		_, _ = c.Abort(abortCtx, "")
	}
	return result, err
}

// Abort cancels the current Agent run. Pass an empty runID to abort whichever
// run is active.
func (c *Client) Abort(ctx context.Context, runID string) (AbortResult, error) {
	params := map[string]any{}
	if runID != "" {
		params["runId"] = runID
	}
	var result AbortResult
	err := c.Call(ctx, "abort", params, &result)
	return result, err
}

// EnqueueInput queues a steer or followup message for the current Agent run.
func (c *Client) EnqueueInput(ctx context.Context, message, mode string) (json.RawMessage, error) {
	if mode == "" {
		mode = "steer"
	}
	var result json.RawMessage
	err := c.Call(ctx, "enqueue_input", map[string]any{"message": message, "mode": mode}, &result)
	return result, err
}

// ListQueuedInputs returns queued inputs as raw JSON values.
func (c *Client) ListQueuedInputs(ctx context.Context) ([]json.RawMessage, error) {
	var result []json.RawMessage
	err := c.Call(ctx, "list_queued_inputs", nil, &result)
	return result, err
}

// RemoveQueuedInput removes a queued input by ID.
func (c *Client) RemoveQueuedInput(ctx context.Context, id string) (RemovedResult, error) {
	var result RemovedResult
	err := c.Call(ctx, "remove_queued_input", map[string]any{"id": id}, &result)
	return result, err
}

// SetPlanMode enables or disables planning mode.
func (c *Client) SetPlanMode(ctx context.Context, enabled bool) (State, error) {
	var result State
	err := c.Call(ctx, "set_plan_mode", map[string]any{"enabled": enabled}, &result)
	return result, err
}

// SetModelRole selects an existing model role, optionally with a model ID.
func (c *Client) SetModelRole(ctx context.Context, role, modelID string) (State, error) {
	params := map[string]any{"role": role}
	if modelID != "" {
		params["modelId"] = modelID
	}
	var result State
	err := c.Call(ctx, "set_model_role", params, &result)
	return result, err
}

// GetMessages returns the messages in a session as raw JSON values.
func (c *Client) GetMessages(ctx context.Context, sessionID string) ([]json.RawMessage, error) {
	params := optionalSession(sessionID)
	var result []json.RawMessage
	err := c.Call(ctx, "get_messages", params, &result)
	return result, err
}

// GetSessionStats returns the latest run metrics for a session, if present.
func (c *Client) GetSessionStats(ctx context.Context, sessionID string) (json.RawMessage, error) {
	params := optionalSession(sessionID)
	var result json.RawMessage
	err := c.Call(ctx, "get_session_stats", params, &result)
	return result, err
}

// ListSessions returns sessions in the active workspace as raw JSON values.
func (c *Client) ListSessions(ctx context.Context, limit int) ([]json.RawMessage, error) {
	if limit <= 0 {
		limit = 20
	}
	var result []json.RawMessage
	err := c.Call(ctx, "list_sessions", map[string]any{"limit": limit}, &result)
	return result, err
}

// NewSession creates and activates a new session.
func (c *Client) NewSession(ctx context.Context) (State, error) {
	var result State
	err := c.Call(ctx, "new_session", nil, &result)
	return result, err
}

// OpenSession activates an existing session in the active workspace.
func (c *Client) OpenSession(ctx context.Context, sessionID string) (State, error) {
	var result State
	err := c.Call(ctx, "open_session", map[string]any{"sessionId": sessionID}, &result)
	return result, err
}

// ForkSession creates a branch from a session and optional message ID.
func (c *Client) ForkSession(ctx context.Context, sessionID, messageID string) (json.RawMessage, error) {
	params := map[string]any{"sessionId": sessionID}
	if messageID != "" {
		params["messageId"] = messageID
	}
	var result json.RawMessage
	err := c.Call(ctx, "fork_session", params, &result)
	return result, err
}

// RenameSession changes a session's title.
func (c *Client) RenameSession(ctx context.Context, sessionID, title string) (json.RawMessage, error) {
	var result json.RawMessage
	err := c.Call(ctx, "rename_session", map[string]any{"sessionId": sessionID, "title": title}, &result)
	return result, err
}

// DeleteSession deletes a session, unless it is the active session.
func (c *Client) DeleteSession(ctx context.Context, sessionID string) (DeletedResult, error) {
	var result DeletedResult
	err := c.Call(ctx, "delete_session", map[string]any{"sessionId": sessionID}, &result)
	return result, err
}

// RespondToApproval accepts or denies a pending tool approval request.
func (c *Client) RespondToApproval(ctx context.Context, requestID string, approved bool) (ApprovalResponse, error) {
	var result ApprovalResponse
	err := c.Call(ctx, "approval_respond", map[string]any{"requestId": requestID, "approved": approved}, &result)
	return result, err
}

func optionalSession(sessionID string) map[string]any {
	if sessionID == "" {
		return map[string]any{}
	}
	return map[string]any{"sessionId": sessionID}
}

// Close asks the server to shut down cleanly, then kills it if it does not exit
// within ten seconds.
func (c *Client) Close() error {
	c.closeOnce.Do(func() {
		if !c.started.Load() || c.closed.Load() {
			return
		}
		ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		_ = c.Call(ctx, "shutdown", nil, nil)

		select {
		case <-c.done:
		case <-ctx.Done():
			_ = c.cmd.Process.Kill()
			select {
			case <-c.done:
				c.closeErr = ctx.Err()
			case <-time.After(2 * time.Second):
				c.closeErr = fmt.Errorf("stop ForgeX RPC process: %w", ctx.Err())
			}
		}
	})
	return c.closeErr
}

func buildCommand(options Options) ([]string, error) {
	var args []string
	if len(options.Command) == 0 {
		args = []string{"forgex", "rpc"}
	} else {
		args = append([]string(nil), options.Command...)
	}
	if strings.TrimSpace(args[0]) == "" {
		return nil, errors.New("ForgeX RPC command must not be empty")
	}
	if options.ConfigPath != "" {
		args = append(args, "--config", options.ConfigPath)
	}
	if options.PermissionMode != "" {
		args = append(args, "--mode", options.PermissionMode)
	}
	if options.SessionID != "" {
		args = append(args, "--session", options.SessionID)
	}
	if options.PlanMode {
		args = append(args, "--plan")
	}
	return args, nil
}

func mergeEnvironment(overrides map[string]string) []string {
	values := make(map[string]string)
	for _, entry := range os.Environ() {
		key, value, ok := strings.Cut(entry, "=")
		if ok {
			values[key] = value
		}
	}
	for key, value := range overrides {
		values[key] = value
	}
	env := make([]string, 0, len(values))
	for key, value := range values {
		env = append(env, key+"="+value)
	}
	return env
}

type eventStream struct {
	mu     sync.Mutex
	queue  []ServerMessage
	notify chan struct{}
	stop   chan struct{}
	out    chan ServerMessage
	closed bool
}

func newEventStream() *eventStream {
	stream := &eventStream{
		notify: make(chan struct{}, 1),
		stop:   make(chan struct{}),
		out:    make(chan ServerMessage),
	}
	go stream.run()
	return stream
}

func (s *eventStream) push(message ServerMessage) {
	s.mu.Lock()
	if s.closed {
		s.mu.Unlock()
		return
	}
	s.queue = append(s.queue, message)
	s.mu.Unlock()
	select {
	case s.notify <- struct{}{}:
	default:
	}
}

func (s *eventStream) close() {
	s.mu.Lock()
	if !s.closed {
		s.closed = true
		close(s.stop)
	}
	s.mu.Unlock()
	select {
	case s.notify <- struct{}{}:
	default:
	}
}

func (s *eventStream) run() {
	defer close(s.out)
	for {
		s.mu.Lock()
		if len(s.queue) == 0 {
			closed := s.closed
			s.mu.Unlock()
			if closed {
				return
			}
			select {
			case <-s.notify:
				continue
			case <-s.stop:
				return
			}
		}
		message := s.queue[0]
		s.queue[0] = ServerMessage{}
		s.queue = s.queue[1:]
		s.mu.Unlock()
		select {
		case s.out <- message:
		case <-s.stop:
			return
		}
	}
}

