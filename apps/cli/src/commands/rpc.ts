import { randomUUID } from 'node:crypto';
import { stdin, stdout } from 'node:process';
import { resolve } from 'node:path';
import {
  FORGEX_RPC_MAX_LINE_BYTES,
  FORGEX_RPC_PROTOCOL_VERSION,
  ForgeXRpcRequestSchema,
  ForgeError,
  createLogger,
  redactText,
  type ForgeXRpcMethod,
  type ForgeXRpcRequest,
  type ForgeXRpcServerMessage,
} from '@forgex/shared';
import type { ModelRole } from '@forgex/models';
import { createProgressGuardPolicy } from '@forgex/core';
import type { ApprovalRequest } from '@forgex/shared';
import { flagBool, flagString, type ParsedArgs } from '../args.js';
import { loadConfig, type LoadedConfig } from '../config/load-config.js';
import { modelSetupHint } from '../config/setup-hint.js';
import { VERSION } from '../version.js';
import { createRuntime, type ForgeRuntime } from '../runtime/create-runtime.js';

const RPC_CAPABILITIES: readonly ForgeXRpcMethod[] = [
  'ping',
  'get_state',
  'run',
  'abort',
  'enqueue_input',
  'list_queued_inputs',
  'remove_queued_input',
  'set_plan_mode',
  'set_model_role',
  'get_messages',
  'get_session_stats',
  'list_sessions',
  'new_session',
  'open_session',
  'fork_session',
  'rename_session',
  'delete_session',
  'approval_respond',
  'shutdown',
];

interface ActiveRun {
  id: string;
  requestId: string;
  controller: AbortController;
  promise: Promise<unknown>;
}

interface PendingApproval {
  finish(approved: boolean): void;
  timer: NodeJS.Timeout;
}

export async function rpcCommand(args: ParsedArgs, options: { cwd: string }): Promise<number> {
  const supportedFlags = new Set(['config', 'mode', 'session', 'plan']);
  const unsupportedFlags = Object.keys(args.flags).filter((name) => !supportedFlags.has(name));
  if (unsupportedFlags.length > 0) {
    throw new ForgeError('CONFIG_INVALID', `Unsupported RPC option(s): ${unsupportedFlags.map((name) => `--${name}`).join(', ')}`);
  }
  if (args.positionals.length > 0) {
    throw new ForgeError('CONFIG_INVALID', 'Usage: forgex rpc [--config <path>] [--mode <permission-mode>] [--session <id>]');
  }

  const configPath = flagString(args.flags, 'config');
  const mode = flagString(args.flags, 'mode');
  const loaded = loadConfig({
    cwd: options.cwd,
    ...(configPath ? { configPath } : {}),
    ...(mode ? { permissionMode: mode } : {}),
  });
  if (!loaded.modelConfigured) {
    throw new ForgeError('CONFIG_INVALID', modelSetupHint({ interactive: false }));
  }

  const server = new ForgeXRpcServer({
    cwd: options.cwd,
    loaded,
    ...(flagString(args.flags, 'session') ? { sessionId: flagString(args.flags, 'session')! } : {}),
    initialPlanMode: flagBool(args.flags, 'plan'),
  });
  return await server.start();
}

class ForgeXRpcServer {
  private runtime: ForgeRuntime;
  private readonly cwd: string;
  private readonly loaded: LoadedConfig;
  private readonly initialPlanMode: boolean;
  private planMode = false;
  private runtimeClosed = false;
  private activeRun: ActiveRun | undefined;
  private unsubscribeEvents: (() => void) | undefined;
  private readonly pendingApprovals = new Map<string, PendingApproval>();
  private readonly activeRequestIds = new Set<string>();
  private eventSequence = 0;
  private inputBuffer: Buffer<ArrayBufferLike> = Buffer.alloc(0);
  private inputTail: Promise<void> = Promise.resolve();
  private readonly outputQueue: Array<{ record: string; bytes: number }> = [];
  private outputQueueBytes = 0;
  private outputBlocked = false;
  private stopPromise: Promise<void> | undefined;
  private stopping = false;
  private exitCode = 0;
  private finish?: (code: number) => void;

  constructor(options: { cwd: string; loaded: LoadedConfig; sessionId?: string; initialPlanMode: boolean }) {
    this.cwd = options.cwd;
    this.loaded = options.loaded;
    this.initialPlanMode = options.initialPlanMode;
    this.runtime = this.createSessionRuntime(options.sessionId);
    try {
      this.assertActiveSessionWorkspace();
      this.attachAgentEvents();
    } catch (error) {
      void this.runtime.close().catch(() => undefined);
      this.runtimeClosed = true;
      throw error;
    }
  }

  async start(): Promise<number> {
    try {
      await this.runtime.connectMcp();
    } catch (error) {
      await this.runtime.close();
      this.runtimeClosed = true;
      throw error;
    }
    return await new Promise<number>((resolveFinished) => {
      this.finish = resolveFinished;
      stdin.on('data', this.onData);
      stdin.once('end', this.onEnd);
      stdout.on('error', this.onOutputError);
      stdin.resume();
      this.send({
        type: 'ready',
        protocolVersion: FORGEX_RPC_PROTOCOL_VERSION,
        forgeXVersion: VERSION,
        workspaceRoot: this.workspaceRoot(),
        sessionId: this.runtime.agent.sessionId,
        capabilities: RPC_CAPABILITIES,
      });
      if (this.initialPlanMode) {
        this.runtime.agent.setPlanMode(true);
        this.planMode = true;
      }
    });
  }

  private readonly onData = (chunk: Buffer | string): void => {
    if (this.stopping) return;
    const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, 'utf8');
    this.inputBuffer = this.inputBuffer.length === 0 ? data : Buffer.concat([this.inputBuffer, data]);
    let newline = this.inputBuffer.indexOf(0x0a);
    while (newline >= 0) {
      const line = this.inputBuffer.subarray(0, newline);
      this.inputBuffer = this.inputBuffer.subarray(newline + 1);
      const record = line.length > 0 && line.at(-1) === 0x0d ? line.subarray(0, line.length - 1) : line;
      if (record.length > FORGEX_RPC_MAX_LINE_BYTES) {
        this.sendError(null, 'INVALID_REQUEST', `RPC record exceeds ${FORGEX_RPC_MAX_LINE_BYTES} bytes`);
        void this.stop(2);
        return;
      }
      this.enqueueLine(record);
      newline = this.inputBuffer.indexOf(0x0a);
    }
    if (this.inputBuffer.length > FORGEX_RPC_MAX_LINE_BYTES) {
      this.sendError(null, 'INVALID_REQUEST', `RPC record exceeds ${FORGEX_RPC_MAX_LINE_BYTES} bytes`);
      void this.stop(2);
    }
  };

  private readonly onEnd = (): void => {
    if (this.inputBuffer.length > 0) {
      const trailing = this.inputBuffer;
      this.inputBuffer = Buffer.alloc(0);
      this.enqueueLine(trailing);
    }
    void this.inputTail.finally(() => this.stop(0));
  };

  private readonly onOutputError = (): void => {
    void this.stop(1);
  };

  private readonly onOutputDrain = (): void => {
    this.outputBlocked = false;
    while (!this.outputBlocked && this.outputQueue.length > 0) {
      const next = this.outputQueue.shift()!;
      this.outputQueueBytes -= next.bytes;
      if (!stdout.write(next.record)) {
        this.outputBlocked = true;
        stdout.once('drain', this.onOutputDrain);
      }
    }
  };

  private enqueueLine(line: Buffer): void {
    this.inputTail = this.inputTail.then(async () => {
      let value: unknown;
      try {
        value = new TextDecoder('utf-8', { fatal: true }).decode(line);
      } catch {
        this.sendError(null, 'INVALID_REQUEST', 'RPC record must be valid UTF-8');
        return;
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(value as string) as unknown;
      } catch {
        this.sendError(null, 'INVALID_REQUEST', 'RPC record must be a JSON object');
        return;
      }
      const result = ForgeXRpcRequestSchema.safeParse(parsed);
      if (!result.success) {
        const id = isRecord(parsed) && typeof parsed.id === 'string' ? parsed.id : null;
        const issue = result.error.issues[0];
        this.sendError(id, 'INVALID_REQUEST', issue?.message ?? 'RPC request validation failed');
        return;
      }
      await this.handleRequest(result.data);
    }).catch((error: unknown) => {
      this.sendError(null, 'INTERNAL', errorMessage(error));
    });
  }

  private async handleRequest(request: ForgeXRpcRequest): Promise<void> {
    if (this.activeRequestIds.has(request.id)) {
      this.sendError(request.id, 'DUPLICATE_REQUEST_ID', 'A request with this id is already active');
      return;
    }
    this.activeRequestIds.add(request.id);

    if (request.method === 'run') {
      this.startRun(request);
      return;
    }

    try {
      if (request.method === 'shutdown') {
        this.sendSuccess(request.id, { stopping: true });
        await this.stop(0);
        return;
      }
      const result = await this.dispatch(request);
      this.sendSuccess(request.id, result);
    } catch (error) {
      this.sendError(request.id, errorCode(error), errorMessage(error));
      if (this.stopping) await this.stop(1);
    } finally {
      this.activeRequestIds.delete(request.id);
    }
  }

  private startRun(request: Extract<ForgeXRpcRequest, { method: 'run' }>): void {
    if (this.activeRun) {
      this.activeRequestIds.delete(request.id);
      this.sendError(request.id, 'AGENT_BUSY', 'Agent is already running; use enqueue_input or abort');
      return;
    }
    const active: ActiveRun = {
      id: request.id,
      requestId: request.id,
      controller: new AbortController(),
      promise: Promise.resolve(),
    };
    this.activeRun = active;
    active.promise = this.runtime.agent.run(request.params.message, { signal: active.controller.signal });
    void active.promise.then(
      (result) => this.sendSuccess(active.requestId, { runId: active.id, result }),
      (error: unknown) => this.sendError(active.requestId, errorCode(error), errorMessage(error)),
    ).finally(() => {
      this.activeRequestIds.delete(active.requestId);
      if (this.activeRun === active) this.activeRun = undefined;
    });
  }

  private async dispatch(request: Exclude<ForgeXRpcRequest, { method: 'run' | 'shutdown' }>): Promise<unknown> {
    switch (request.method) {
      case 'ping':
        return { protocolVersion: FORGEX_RPC_PROTOCOL_VERSION };
      case 'get_state':
        return this.getState();
      case 'abort': {
        const active = this.activeRun;
        if (!active || (request.params.runId !== undefined && request.params.runId !== active.id)) {
          return { aborted: false };
        }
        active.controller.abort(new ForgeError('ABORTED', 'RPC client requested cancellation'));
        this.resolvePendingApprovals(false);
        return { aborted: true, runId: active.id };
      }
      case 'enqueue_input':
        return this.runtime.agent.enqueueInput(request.params.message, request.params.mode ?? 'steer');
      case 'list_queued_inputs':
        return this.runtime.agent.listQueuedInputs().map((item) => ({ ...item }));
      case 'remove_queued_input':
        return { removed: this.runtime.agent.removeQueuedInput(request.params.id) };
      case 'set_plan_mode':
        this.assertIdle('set_plan_mode');
        this.runtime.agent.setPlanMode(request.params.enabled);
        this.planMode = request.params.enabled;
        return this.getState();
      case 'set_model_role':
        this.assertIdle('set_model_role');
        this.runtime.agent.setModelRole(request.params.role as ModelRole, request.params.modelId);
        return this.getState();
      case 'get_messages': {
        const session = this.requireSession(request.params.sessionId ?? this.runtime.agent.sessionId);
        return this.runtime.store.getMessages(session.id);
      }
      case 'get_session_stats': {
        const session = this.requireSession(request.params.sessionId ?? this.runtime.agent.sessionId);
        return this.runtime.store.getLatestMetrics(session.id);
      }
      case 'list_sessions':
        return this.runtime.store.listSessions(Number.MAX_SAFE_INTEGER)
          .filter((session) => this.isActiveWorkspace(session.workspace))
          .slice(0, request.params.limit ?? 20)
          .map((session) => ({ ...session }));
      case 'new_session':
        this.assertIdle('new_session');
        await this.replaceRuntime();
        return this.getState();
      case 'open_session': {
        this.assertIdle('open_session');
        this.requireSession(request.params.sessionId);
        await this.replaceRuntime(request.params.sessionId);
        return this.getState();
      }
      case 'fork_session': {
        this.assertIdle('fork_session');
        const session = this.requireSession(request.params.sessionId);
        const fork = this.runtime.store.forkSession(session.id, request.params.messageId);
        return { ...fork };
      }
      case 'rename_session': {
        this.assertIdle('rename_session');
        const session = this.requireSession(request.params.sessionId);
        this.runtime.store.updateSession(session.id, { title: request.params.title });
        const updated = this.runtime.store.getSession(session.id);
        if (!updated) throw new ForgeError('SESSION_ERROR', 'Session was not found after rename');
        return { ...updated };
      }
      case 'delete_session': {
        this.assertIdle('delete_session');
        const session = this.requireSession(request.params.sessionId);
        if (session.id === this.runtime.agent.sessionId) {
          throw new ForgeError('SESSION_ERROR', 'The active Agent session cannot be deleted');
        }
        return { deleted: this.runtime.store.deleteSession(session.id) };
      }
      case 'approval_respond': {
        const pending = this.pendingApprovals.get(request.params.requestId);
        if (!pending) return { accepted: false };
        pending.finish(request.params.approved);
        return { accepted: true };
      }
    }
  }

  private createSessionRuntime(sessionId?: string): ForgeRuntime {
    return createRuntime({
      cwd: this.cwd,
      loaded: this.loaded,
      logger: createLogger({ level: 'error' }),
      approvalHandler: (request) => this.requestApproval(request),
      loopPolicies: [createProgressGuardPolicy({ profile: 'minimal' })],
      ...(sessionId ? { sessionId } : {}),
    });
  }

  private attachAgentEvents(): void {
    this.unsubscribeEvents?.();
    this.unsubscribeEvents = this.runtime.agent.events.on((event) => {
      const message: ForgeXRpcServerMessage = {
        type: 'event',
        sequence: ++this.eventSequence,
        ...(this.activeRun ? { runId: this.activeRun.id } : {}),
        event,
      };
      this.send(message);
    });
  }

  private requestApproval(request: ApprovalRequest): Promise<boolean> {
    if (this.stopping) return Promise.resolve(false);
    const timeoutMs = this.runtime.config.security.approvalTimeoutMs;
    return new Promise<boolean>((resolveApproval) => {
      let settled = false;
      const finish = (approved: boolean): void => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pendingApprovals.delete(request.id);
        resolveApproval(approved);
      };
      const timer = setTimeout(() => finish(false), Math.max(50, timeoutMs - 50));
      timer.unref?.();
      this.pendingApprovals.set(request.id, { finish, timer });
      this.send({ type: 'approval_request', request, timeoutMs });
    });
  }

  private async replaceRuntime(sessionId?: string): Promise<void> {
    this.resolvePendingApprovals(false);
    this.unsubscribeEvents?.();
    try {
      await this.runtime.close();
      this.runtimeClosed = true;
      this.runtime = this.createSessionRuntime(sessionId);
      this.runtimeClosed = false;
      await this.runtime.connectMcp();
      this.assertActiveSessionWorkspace();
    } catch (error) {
      if (!this.runtimeClosed) await this.runtime.close().catch(() => undefined);
      this.stopping = true;
      throw error;
    }
    this.planMode = false;
    this.attachAgentEvents();
  }

  private assertActiveSessionWorkspace(): void {
    const session = this.runtime.store.getSession(this.runtime.agent.sessionId);
    if (!session || !this.isActiveWorkspace(session.workspace)) {
      throw new ForgeError('SESSION_ERROR', 'The requested session does not belong to this workspace');
    }
  }

  private requireSession(sessionId: string) {
    const session = this.runtime.store.getSession(sessionId);
    if (!session) throw new ForgeError('SESSION_ERROR', `Session not found: ${sessionId}`);
    if (!this.isActiveWorkspace(session.workspace)) {
      throw new ForgeError('SESSION_ERROR', 'Session access is limited to the active workspace');
    }
    return session;
  }

  private isActiveWorkspace(workspace: string): boolean {
    return normalizePath(workspace) === normalizePath(this.workspaceRoot());
  }

  private workspaceRoot(): string {
    return resolve(this.runtime.settings.workspaceRoots[0] ?? this.cwd);
  }

  private getState(): Record<string, unknown> {
    const provider = this.runtime.agent.currentProvider;
    return {
      workspaceRoot: this.workspaceRoot(),
      sessionId: this.runtime.agent.sessionId,
      model: provider.config.model,
      ...(provider.currentModelId ? { modelId: provider.currentModelId } : {}),
      ...(provider.currentModelRole ? { modelRole: provider.currentModelRole } : {}),
      planMode: this.planMode,
      busy: Boolean(this.activeRun),
      ...(this.activeRun ? { runId: this.activeRun.id } : {}),
    };
  }

  private assertIdle(method: string): void {
    if (this.activeRun) throw new ForgeError('CONFIG_INVALID', `${method} is unavailable while the Agent is running`);
  }

  private resolvePendingApprovals(approved: boolean): void {
    for (const pending of [...this.pendingApprovals.values()]) pending.finish(approved);
  }

  private sendSuccess(id: string, result: unknown): void {
    this.send({ type: 'response', id, ok: true, result });
  }

  private sendError(id: string | null, code: string, message: string): void {
    this.send({ type: 'response', id, ok: false, error: { code, message: redactText(message) } });
  }

  private send(message: ForgeXRpcServerMessage): void {
    if (stdout.destroyed || !stdout.writable) return;
    try {
      const record = `${JSON.stringify(message)}\n`;
      const bytes = Buffer.byteLength(record, 'utf8');
      if (this.outputBlocked || this.outputQueue.length > 0) {
        if (this.outputQueueBytes + bytes > 16 * 1024 * 1024) {
          void this.stop(1);
          return;
        }
        this.outputQueue.push({ record, bytes });
        this.outputQueueBytes += bytes;
        return;
      }
      if (!stdout.write(record)) {
        this.outputBlocked = true;
        stdout.once('drain', this.onOutputDrain);
      }
    } catch {
      // The parent may have closed the pipe while ForgeX was shutting down.
      void this.stop(1);
    }
  }

  private stop(code: number): Promise<void> {
    if (this.stopPromise) return this.stopPromise;
    this.stopping = true;
    this.exitCode = code;
    stdin.pause();
    this.stopPromise = (async () => {
      this.activeRun?.controller.abort(new ForgeError('ABORTED', 'RPC client disconnected'));
      this.resolvePendingApprovals(false);
      await this.activeRun?.promise.catch(() => undefined);
      this.unsubscribeEvents?.();
      try {
        if (!this.runtimeClosed) {
          await this.runtime.close();
          this.runtimeClosed = true;
        }
      } catch {
        this.exitCode = 1;
      } finally {
        stdin.removeListener('data', this.onData);
        stdin.removeListener('end', this.onEnd);
        stdout.removeListener('error', this.onOutputError);
        stdout.removeListener('drain', this.onOutputDrain);
        this.outputQueue.length = 0;
        this.outputQueueBytes = 0;
        this.finish?.(this.exitCode);
      }
    })();
    return this.stopPromise;
  }
}

function normalizePath(path: string): string {
  const normalized = resolve(path).replace(/[\\/]+$/, '');
  return process.platform === 'win32' ? normalized.toLocaleLowerCase('en-US') : normalized;
}

function errorCode(error: unknown): string {
  if (error instanceof ForgeError) return error.code;
  if (isRecord(error) && typeof error.code === 'string') return error.code;
  return 'INTERNAL';
}

function errorMessage(error: unknown): string {
  return redactText(error instanceof Error ? error.message : String(error));
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
