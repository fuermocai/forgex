import { spawn, type ChildProcess } from 'node:child_process';
import { ForgeError } from '@forgex/shared';
import { killTree, resolveLaunch } from '@forgex/tools';
import type { McpToolCallResult, McpToolDefinition, McpToolTransport } from './mcp-tool-adapter.js';

const MCP_PROTOCOL_VERSION = '2024-11-05';
const CLIENT_VERSION = '1.0.0';
const MAX_LINE_BYTES = 1024 * 1024;
const MAX_TOOLS = 4096;
const MAX_TOOL_PAGES = 100;
const MAX_ABANDONED_REQUESTS = 256;
const MAX_STDERR_BYTES = 16 * 1024;
const SHUTDOWN_TIMEOUT_MS = 1_000;

export interface McpStdioServerConfig {
  serverId: string;
  command: string;
  args?: readonly string[];
  cwd?: string;
  env?: Readonly<Record<string, string>>;
  /** Additional parent-process environment variable names to pass through. */
  inheritEnv?: readonly string[];
  /**
   * 允许 `inheritEnv` 传入"看起来像密钥"的变量名（*_KEY / *TOKEN / *SECRET …）。
   * 默认关闭：误配一个 `AWS_SECRET_ACCESS_KEY` 就把凭据递给了第三方子进程（09·P4）。
   * 真的需要时显式打开，并在配置评审里留下记录。
   */
  allowSensitiveEnv?: boolean;
  timeoutMs?: number;
  startupTimeoutMs?: number;
}

interface PendingRequest {
  resolve(value: unknown): void;
  reject(error: Error): void;
  timer: NodeJS.Timeout;
  signal?: AbortSignal;
  abortListener?: () => void;
}

/** Implements the MCP JSON-RPC stdio transport for one configured server. */
export class McpStdioClient implements McpToolTransport {
  private discoveredTools: readonly McpToolDefinition[] = [];

  private readonly child: ChildProcess;
  private readonly serverId: string;
  private readonly timeoutMs: number;
  private readonly startupTimeoutMs: number;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly abandonedIds = new Set<number>();
  private readonly exited: Promise<void>;
  private resolveExited!: () => void;
  private stdoutBuffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private stderrBytes = 0;
  private stderrDiagnostic = '';
  private blockedInheritedEnv: string[] = [];
  private nextRequestId = 1;
  private started = false;
  private closed = false;
  private failure: Error | undefined;
  private closePromise: Promise<void> | undefined;

  private constructor(child: ChildProcess, config: McpStdioServerConfig) {
    this.child = child;
    this.serverId = config.serverId;
    this.timeoutMs = config.timeoutMs ?? 30_000;
    this.startupTimeoutMs = config.startupTimeoutMs ?? 15_000;
    this.exited = new Promise<void>((resolveExit) => { this.resolveExited = resolveExit; });
    child.stdout?.on('data', this.onStdout);
    child.stderr?.on('data', this.onStderr);
    child.once('error', this.onChildError);
    child.once('close', this.onChildClose);
  }

  get tools(): readonly McpToolDefinition[] {
    return this.discoveredTools;
  }

  /** Returns bounded process diagnostics for host-side troubleshooting only. */
  getDiagnostics(): string {
    return this.stderrDiagnostic;
  }

  /**
   * `inheritEnv` 里被拒绝继承的变量名（名字像凭据）。
   * 宿主应把它展示给用户，而不是静默丢弃（09·P4）。
   */
  get blockedEnvNames(): readonly string[] {
    return this.blockedInheritedEnv;
  }

  /** Starts the configured process, completes MCP initialization, and discovers tools. */
  static async connect(config: McpStdioServerConfig): Promise<McpStdioClient> {
    let client: McpStdioClient | undefined;
    try {
      const launch = resolveLaunch(config.command, config.args ?? []);
      const childEnv = buildChildEnvironment(
        config.inheritEnv ?? [],
        config.env,
        config.allowSensitiveEnv === true,
      );
      const child = spawn(launch.command, launch.args, {
        shell: false,
        cwd: config.cwd,
        env: childEnv.env,
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsVerbatimArguments: launch.windowsVerbatimArguments,
      });
      client = new McpStdioClient(child, config);
      client.blockedInheritedEnv = childEnv.blocked;
      await client.initialize();
      return client;
    } catch (error) {
      await client?.close().catch(() => undefined);
      if (error instanceof ForgeError && (error.code === 'MCP_PROTOCOL_ERROR' || error.code === 'MCP_CONNECT_FAILED')) throw error;
      throw new ForgeError(
        'MCP_CONNECT_FAILED',
        `Could not connect to MCP server ${config.serverId}`,
        { cause: error, details: { serverId: config.serverId } },
      );
    }
  }

  /** Calls a discovered remote tool and maps the MCP result to the adapter contract. */
  async callTool(
    params: { name: string; arguments: Record<string, unknown> },
    options: { signal: AbortSignal },
  ): Promise<McpToolCallResult> {
    if (!this.tools.some((tool) => tool.name === params.name)) {
      throw new ForgeError('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} has no discovered tool named ${params.name}`);
    }
    const response = await this.request('tools/call', {
      name: params.name,
      arguments: params.arguments,
    }, this.timeoutMs, options.signal);
    if (!isRecord(response) || !Array.isArray(response.content) && response.structuredContent === undefined) {
      throw new ForgeError('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} returned an invalid tools/call result`);
    }
    if (response.isError !== undefined && typeof response.isError !== 'boolean') {
      throw new ForgeError('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} returned an invalid isError value`);
    }
    return {
      ...(response.isError === true ? { isError: true } : {}),
      ...(response.structuredContent !== undefined ? { structuredContent: response.structuredContent } : {}),
      ...(Array.isArray(response.content) ? { content: response.content } : {}),
    };
  }

  /** Stops the server process and rejects all in-flight requests; safe to call repeatedly. */
  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.rejectPending(new ForgeError('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} was closed`));
    this.closePromise = (async () => {
      if (this.child.stdin && !this.child.stdin.destroyed) this.child.stdin.end();
      const exited = await waitFor(this.exited, SHUTDOWN_TIMEOUT_MS);
      if (exited) return;
      killTree(this.child);
      const treeKilled = await waitFor(this.exited, SHUTDOWN_TIMEOUT_MS);
      if (!treeKilled) {
        try {
          this.child.kill('SIGKILL');
        } catch {
          // Process may have exited between the timeout and the kill.
        }
        const forcedExit = await waitFor(this.exited, SHUTDOWN_TIMEOUT_MS);
        if (!forcedExit) {
          throw new ForgeError('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} did not exit after termination`);
        }
      }
    })();
    return this.closePromise;
  }

  private async initialize(): Promise<void> {
    const result = await this.request('initialize', {
      protocolVersion: MCP_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: 'forgex-agent', version: CLIENT_VERSION },
    }, this.startupTimeoutMs, undefined, 'MCP_CONNECT_FAILED');
    if (!isRecord(result) || result.protocolVersion !== MCP_PROTOCOL_VERSION || !isRecord(result.capabilities)) {
      throw new ForgeError('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} returned an invalid initialize result`);
    }
    this.writeNotification('notifications/initialized');

    const tools: McpToolDefinition[] = [];
    const seenNames = new Set<string>();
    const cursors = new Set<string>();
    let cursor: string | undefined;
    for (let page = 0; page < MAX_TOOL_PAGES; page += 1) {
      const pageResult = await this.request('tools/list', cursor ? { cursor } : {}, this.startupTimeoutMs, undefined, 'MCP_CONNECT_FAILED');
      if (!isRecord(pageResult) || !Array.isArray(pageResult.tools)) {
        throw new ForgeError('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} returned an invalid tools/list result`);
      }
      for (const entry of pageResult.tools) {
        if (!isRecord(entry) || typeof entry.name !== 'string' || !isRecord(entry.inputSchema)) {
          throw new ForgeError('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} returned an invalid tool definition`);
        }
        if (entry.description !== undefined && typeof entry.description !== 'string') {
          throw new ForgeError('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} returned an invalid tool description`);
        }
        if (seenNames.has(entry.name)) {
          throw new ForgeError('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} returned duplicate tool names`);
        }
        seenNames.add(entry.name);
        tools.push({
          name: entry.name,
          ...(entry.description !== undefined ? { description: entry.description } : {}),
          inputSchema: entry.inputSchema,
        });
        if (tools.length > MAX_TOOLS) {
          throw new ForgeError('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} returned too many tools`);
        }
      }
      if (pageResult.nextCursor === undefined) {
        this.discoveredTools = tools;
        this.started = true;
        return;
      }
      if (typeof pageResult.nextCursor !== 'string' || pageResult.nextCursor.length === 0 || cursors.has(pageResult.nextCursor)) {
        throw new ForgeError('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} returned an invalid pagination cursor`);
      }
      cursors.add(pageResult.nextCursor);
      cursor = pageResult.nextCursor;
    }
    throw new ForgeError('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} exceeded the tools/list page limit`);
  }

  private request(
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
    signal?: AbortSignal,
    timeoutCode: 'MCP_CONNECT_FAILED' | 'MCP_PROTOCOL_ERROR' = 'MCP_PROTOCOL_ERROR',
  ): Promise<unknown> {
    if (this.closed || this.failure) return Promise.reject(this.failure ?? new ForgeError('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} is closed`));
    if (signal?.aborted) return Promise.reject(abortError(this.serverId));
    const id = this.nextRequestId++;
    const message = JSON.stringify({ jsonrpc: '2.0', id, method, params });
    if (Buffer.byteLength(message, 'utf8') > MAX_LINE_BYTES) {
      return Promise.reject(new ForgeError('MCP_PROTOCOL_ERROR', 'MCP request exceeded the line size limit'));
    }
    return new Promise<unknown>((resolveRequest, rejectRequest) => {
      const pending: PendingRequest = {
        resolve: resolveRequest,
        reject: rejectRequest,
        timer: setTimeout(() => {
          this.abandon(id);
          this.settle(id, new ForgeError(timeoutCode, `MCP request ${method} timed out`));
        }, timeoutMs),
        ...(signal ? { signal } : {}),
      };
      pending.timer.unref?.();
      if (signal) {
        pending.abortListener = () => {
          this.abandon(id);
          try {
            this.writeNotification('notifications/cancelled', { requestId: id, reason: 'Request aborted by host' });
          } catch {
            // The process may have exited concurrently; the tool outcome stays unknown.
          }
          this.settle(id, abortError(this.serverId));
        };
        signal.addEventListener('abort', pending.abortListener, { once: true });
      }
      this.pending.set(id, pending);
      try {
        this.writeLine(message);
      } catch (error) {
        this.settle(id, asError(error));
      }
    });
  }

  private writeNotification(method: string, params?: Record<string, unknown>): void {
    this.writeLine(JSON.stringify({ jsonrpc: '2.0', method, ...(params ? { params } : {}) }));
  }

  private writeLine(message: string): void {
    if (this.closed || this.failure || !this.child.stdin || this.child.stdin.destroyed || this.child.stdin.writableEnded) {
      throw this.failure ?? new ForgeError('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} stdin is unavailable`);
    }
    this.child.stdin.write(`${message}\n`, 'utf8', (error) => {
      if (error) this.fail(this.errorCode(), `MCP server ${this.serverId} stdin write failed`);
    });
  }

  private readonly onStdout = (chunk: Buffer | string): void => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    this.stdoutBuffer = this.stdoutBuffer.length === 0 ? bytes : Buffer.concat([this.stdoutBuffer, bytes]);
    let newline = this.stdoutBuffer.indexOf(0x0a);
    while (newline >= 0) {
      if (newline > MAX_LINE_BYTES) {
        this.fail('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} exceeded the response line size limit`);
        return;
      }
      const line = this.stdoutBuffer.subarray(0, newline);
      this.stdoutBuffer = this.stdoutBuffer.subarray(newline + 1);
      if (line.length > 0) this.handleLine(line);
      if (this.failure) return;
      newline = this.stdoutBuffer.indexOf(0x0a);
    }
    if (this.stdoutBuffer.length > MAX_LINE_BYTES) {
      this.fail('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} exceeded the response line size limit`);
    }
  };

  private readonly onStderr = (chunk: Buffer | string): void => {
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    const available = Math.max(0, MAX_STDERR_BYTES - this.stderrBytes);
    if (available > 0) {
      const retained = bytes.subarray(0, available);
      this.stderrDiagnostic += retained.toString('utf8');
      this.stderrBytes += retained.length;
    }
  };

  private handleLine(line: Buffer): void {
    let message: unknown;
    try {
      message = JSON.parse(line.toString('utf8')) as unknown;
    } catch {
      this.fail('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} emitted a non-JSON line`);
      return;
    }
    if (!isRecord(message) || message.jsonrpc !== '2.0') {
      this.fail('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} emitted an invalid JSON-RPC message`);
      return;
    }
    if (!Object.hasOwn(message, 'id')) {
      if (typeof message.method !== 'string') this.fail('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} emitted an invalid notification`);
      return;
    }
    const id = message.id;
    if (typeof id !== 'number' || !Number.isInteger(id)) {
      this.fail('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} emitted an invalid response id`);
      return;
    }
    const pending = this.pending.get(id);
    if (!pending) {
      if (this.abandonedIds.delete(id)) return;
      this.fail('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} responded with an unknown request id`);
      return;
    }
    if (Object.hasOwn(message, 'error')) {
      this.settle(id, new ForgeError('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} returned a JSON-RPC error`));
      return;
    }
    if (!Object.hasOwn(message, 'result')) {
      this.fail('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} response had neither result nor error`);
      return;
    }
    this.settle(id, undefined, message.result);
  }

  private readonly onChildError = (): void => {
    this.fail(this.errorCode(), `MCP server ${this.serverId} process failed`);
  };

  private readonly onChildClose = (code: number | null, signal: NodeJS.Signals | null): void => {
    this.resolveExited();
    if (!this.closed) {
      const status = code === null ? `signal ${signal ?? 'unknown'}` : `exit code ${code}`;
      this.fail(this.errorCode(), `MCP server ${this.serverId} exited (${status})`);
    }
  };

  private errorCode(): 'MCP_CONNECT_FAILED' | 'MCP_PROTOCOL_ERROR' {
    return this.started ? 'MCP_PROTOCOL_ERROR' : 'MCP_CONNECT_FAILED';
  }

  private fail(code: 'MCP_CONNECT_FAILED' | 'MCP_PROTOCOL_ERROR', message: string): void {
    if (this.failure) return;
    this.failure = new ForgeError(code, message, { details: { serverId: this.serverId } });
    this.rejectPending(this.failure);
    if (!this.closed) killTree(this.child);
  }

  private rejectPending(error: Error): void {
    for (const id of this.pending.keys()) this.settle(id, error);
  }

  private abandon(id: number): void {
    if (this.abandonedIds.has(id)) return;
    if (this.abandonedIds.size >= MAX_ABANDONED_REQUESTS) {
      this.fail('MCP_PROTOCOL_ERROR', `MCP server ${this.serverId} exceeded the abandoned request limit`);
      return;
    }
    this.abandonedIds.add(id);
  }

  private settle(id: number, error?: Error, value?: unknown, rejected = false): void {
    const pending = this.pending.get(id);
    if (!pending) return;
    this.pending.delete(id);
    clearTimeout(pending.timer);
    if (pending.signal && pending.abortListener) pending.signal.removeEventListener('abort', pending.abortListener);
    if (error) {
      pending.reject(error);
    } else if (!rejected) {
      pending.resolve(value);
    }
  }
}

/** Connects to an MCP server over newline-delimited JSON-RPC on stdio. */
export async function connectMcpStdioServer(config: McpStdioServerConfig): Promise<McpStdioClient> {
  return await McpStdioClient.connect(config);
}

/**
 * MCP servers receive only launch-related environment values by default.
 * Secrets and application credentials require a per-server explicit allowlist.
 */
/**
 * 名字像凭据的环境变量：默认不随 `inheritEnv` 继承。
 * 判据是**名字**而非值，避免在日志里出现明文；需要时由配置显式放行。
 */
const SENSITIVE_ENV_PATTERN = /(SECRET|PASSWORD|PASSWD|TOKEN|API[_-]?KEY|APIKEY|PRIVATE[_-]?KEY|CREDENTIAL|ACCESS[_-]?KEY|AUTH|COOKIE|SESSION[_-]?KEY|LICENSE[_-]?KEY)/i;

/** 变量名是否看起来像凭据（导出给宿主做配置校验/提示） */
export function isSensitiveEnvName(name: string): boolean {
  return SENSITIVE_ENV_PATTERN.test(name);
}

function buildChildEnvironment(
  additionalNames: readonly string[],
  configured: Readonly<Record<string, string>> | undefined,
  allowSensitiveEnv: boolean,
): { env: NodeJS.ProcessEnv; blocked: string[] } {
  const platformNames = process.platform === 'win32'
    ? ['PATH', 'PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'HOMEDRIVE', 'HOMEPATH']
    : ['PATH', 'HOME', 'TMPDIR', 'TMP', 'TEMP', 'LANG', 'LC_ALL', 'LC_CTYPE'];
  const blocked: string[] = [];
  // 平台变量是"运行所需"，不是用户声明的继承；即便名字命中模式也保留
  const platformUpper = new Set(platformNames.map((name) => name.toUpperCase()));
  const allowedUpper = new Set(platformUpper);
  for (const name of additionalNames) {
    if (!allowSensitiveEnv && isSensitiveEnvName(name)) {
      blocked.push(name);
      continue;
    }
    allowedUpper.add(name.toUpperCase());
  }
  const childEnv = Object.create(null) as NodeJS.ProcessEnv;
  for (const [name, value] of Object.entries(process.env)) {
    if (value !== undefined && allowedUpper.has(name.toUpperCase())) childEnv[name] = value;
  }
  // 显式 env 是配置里直接写值，属于有意为之，不经过继承过滤
  for (const [name, value] of Object.entries(configured ?? {})) {
    if (process.platform === 'win32') {
      const previousName = Object.keys(childEnv).find((key) => key.toUpperCase() === name.toUpperCase());
      if (previousName) delete childEnv[previousName];
    }
    childEnv[name] = value;
  }
  return { env: childEnv, blocked };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function abortError(serverId: string): ForgeError {
  return new ForgeError('MCP_PROTOCOL_ERROR', `MCP request to ${serverId} was aborted`);
}

function asError(value: unknown): Error {
  return value instanceof Error ? value : new Error(String(value));
}

async function waitFor(promise: Promise<void>, timeoutMs: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      promise.then(() => true),
      new Promise<boolean>((resolveTimeout) => {
        timer = setTimeout(() => resolveTimeout(false), timeoutMs);
        timer.unref?.();
      }),
    ]);
  } finally {
    if (timer) clearTimeout(timer);
  }
}
