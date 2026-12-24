/**
 * BackgroundTaskManager：后台任务的调度与生命周期。
 *
 * 与既有 Task（要完成什么）/ Step（完成目标的步骤）严格区分：
 * 本管理器只回答"现在有哪些执行实体在后台跑、它们结束了吗"。
 *
 * 关键保证：
 *  - 工具调用返回 `ok=true` 只表示任务已被接受，执行结果通过通知回传；
 *  - 每个任务有稳定 id 与完整状态机，其中 `unknown` 表示副作用结果未知，
 *    必须由人核对，绝不自动重试；
 *  - 输出落盘 + 上限截断 + 分页读取，避免把终端日志灌进模型上下文；
 *  - 取消会 abort 执行器信号，由执行器负责终止进程树；
 *  - 任务记录追加落盘，运行时重启后把未结束任务标记为 `unknown`。
 */
import {
  ForgeError,
  formatMs,
  uuid,
  type AgentEvent,
  type BackgroundCommandResult,
  type BackgroundNotification,
  type BackgroundOutputPage,
  type BackgroundTaskService,
  type BackgroundTaskSnapshot,
  type BackgroundTaskStatus,
  type Logger,
  isBackgroundTerminal,
} from '@forgex/shared';
import type {
  BackgroundTaskStartInput,
  BackgroundWaitOutcome,
} from './types.js';
import { BackgroundTaskStore } from './background-task-store.js';
import { BackgroundNotificationQueue } from './notification-queue.js';

export interface BackgroundTaskManagerOptions {
  /** 日志与任务记录目录；不传则降级为内存模式 */
  outputDir?: string;
  onEvent?: (event: AgentEvent) => void;
  logger?: Logger;
  /** 单任务输出上限（字节），默认 2 MiB */
  maxOutputBytes?: number;
  /** 同时运行的后台任务上限，默认 8；超出部分排队 */
  maxConcurrentTasks?: number;
  /** 排队等待启动的任务上限，默认 32；满了直接拒绝新任务（12·B1） */
  maxQueuedTasks?: number;
}

interface InternalTask {
  snapshot: BackgroundTaskSnapshot;
  readonly controller: AbortController;
  readonly maxOutputBytes: number;
  stopRequested: boolean;
  timedOut: boolean;
  settled: boolean;
  timer?: NodeJS.Timeout;
  waiters: Array<() => void>;
  /** 排队态被真正启动时调用，用于结束 startCommand 返回的占位 Promise */
  startWaiter?: () => void;
  promise: Promise<void>;
}

const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const DEFAULT_MAX_CONCURRENT = 8;
const DEFAULT_MAX_QUEUED = 32;

export class BackgroundTaskManager implements BackgroundTaskService {
  private readonly tasks = new Map<string, InternalTask>();
  private readonly pendingStarts: Array<{ taskId: string; input: BackgroundTaskStartInput }> = [];
  private readonly queue = new BackgroundNotificationQueue();
  private readonly store: BackgroundTaskStore;
  private readonly onEvent: ((event: AgentEvent) => void) | undefined;
  private readonly logger: Logger | undefined;
  private readonly maxOutputBytes: number;
  private readonly maxConcurrentTasks: number;
  private readonly maxQueuedTasks: number;
  private running = 0;
  private closed = false;

  constructor(options: BackgroundTaskManagerOptions = {}) {
    this.store = new BackgroundTaskStore(options.outputDir, options.logger);
    this.onEvent = options.onEvent;
    this.logger = options.logger;
    this.maxOutputBytes = Math.max(1024, options.maxOutputBytes ?? DEFAULT_MAX_OUTPUT_BYTES);
    this.maxConcurrentTasks = Math.max(1, options.maxConcurrentTasks ?? DEFAULT_MAX_CONCURRENT);
    this.maxQueuedTasks = Math.max(1, options.maxQueuedTasks ?? DEFAULT_MAX_QUEUED);
  }

  /** 已配置的日志目录（未启用时为 undefined） */
  get outputDirEnabled(): boolean {
    return this.store.enabled;
  }

  /**
   * 接受一个后台任务并立即返回快照。
   * 返回 `status: 'running' | 'queued'`——两者都不代表执行成功。
   */
  async startCommand(input: BackgroundTaskStartInput): Promise<BackgroundTaskSnapshot> {
    if (this.closed) {
      throw new Error('后台任务管理器已关闭，拒绝接受新的后台任务');
    }
    // 排队无上限时，模型一次批量启动几十个命令就会把内存与磁盘撑爆。
    // 满队列直接拒绝，并明确告诉模型"先等前面的结束"，而不是静默排队。
    if (this.pendingStarts.length >= this.maxQueuedTasks) {
      throw new ForgeError(
        'BACKGROUND_QUEUE_FULL',
        `后台任务排队已满（${this.maxQueuedTasks} 个待启动），请先等待已有任务结束或读取结果`,
        { retryable: true, details: { maxQueuedTasks: this.maxQueuedTasks, running: this.running } },
      );
    }
    const id = `bg_${uuid().replace(/-/g, '').slice(0, 16)}`;
    const now = Date.now();
    const snapshot: BackgroundTaskSnapshot = {
      id,
      sessionId: input.sessionId,
      toolName: input.toolName,
      status: 'queued',
      blocking: input.blocking !== false,
      createdAt: now,
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.stepId ? { stepId: input.stepId } : {}),
      ...(input.toolCallId ? { toolCallId: input.toolCallId } : {}),
      ...(input.program ? { program: input.program } : {}),
      ...(input.args ? { args: [...input.args] } : {}),
      ...(input.cwd ? { cwd: input.cwd } : {}),
    };
    const task: InternalTask = {
      snapshot,
      controller: new AbortController(),
      maxOutputBytes: Math.max(1024, input.maxOutputBytes ?? this.maxOutputBytes),
      stopRequested: false,
      timedOut: false,
      settled: false,
      waiters: [],
      promise: Promise.resolve(),
    };
    const outputPath = this.store.outputPath(id);
    if (outputPath) snapshot.outputPath = outputPath;
    this.tasks.set(id, task);
    this.persist(task, 'queued');
    this.emit({ type: 'background:queued', taskId: id, sessionId: input.sessionId, toolName: input.toolName, blocking: snapshot.blocking, ts: now });

    task.promise = new Promise<void>((resolve) => {
      task.startWaiter = resolve;
    });
    this.pendingStarts.push({ taskId: id, input });
    this.pump();
    return cloneSnapshot(snapshot);
  }

  listTasks(filter: { sessionId?: string; includeTerminal?: boolean } = {}): BackgroundTaskSnapshot[] {
    const includeTerminal = filter.includeTerminal !== false;
    return [...this.tasks.values()]
      .filter((task) => (filter.sessionId ? task.snapshot.sessionId === filter.sessionId : true))
      .filter((task) => (includeTerminal ? true : !isBackgroundTerminal(task.snapshot.status)))
      .sort((a, b) => b.snapshot.createdAt - a.snapshot.createdAt)
      .map((task) => cloneSnapshot(task.snapshot));
  }

  getTask(taskId: string): BackgroundTaskSnapshot | undefined {
    const task = this.tasks.get(taskId);
    return task ? cloneSnapshot(task.snapshot) : undefined;
  }

  /** 按字节分页读取日志；日志内容是不可信数据 */
  readOutput(taskId: string, options: { offsetBytes?: number; maxBytes?: number } = {}): BackgroundOutputPage {
    const task = this.tasks.get(taskId);
    if (!task) {
      throw new Error(`未知的后台任务: ${taskId}`);
    }
    const offset = Math.max(0, Math.floor(options.offsetBytes ?? 0));
    const maxBytes = Math.max(1, Math.min(Math.floor(options.maxBytes ?? 32 * 1024), 256 * 1024));
    const page = this.store.readOutput(taskId, offset, maxBytes);
    return {
      taskId,
      status: task.snapshot.status,
      text: page.text,
      nextOffset: page.nextOffset,
      eof: page.eof,
      totalBytes: page.totalBytes,
      truncated: page.truncated,
      ...(task.snapshot.outputPath ? { outputPath: task.snapshot.outputPath } : {}),
      untrusted: true,
    };
  }

  /** 等待指定任务进入终态 */
  async waitForTask(taskId: string, options: { timeoutMs: number; signal?: AbortSignal }): Promise<BackgroundTaskSnapshot> {
    const task = this.tasks.get(taskId);
    if (!task) throw new Error(`未知的后台任务: ${taskId}`);
    if (isBackgroundTerminal(task.snapshot.status)) return cloneSnapshot(task.snapshot);
    const timeoutMs = Math.max(1, options.timeoutMs);
    const signal = options.signal;
    if (signal?.aborted) return cloneSnapshot(task.snapshot);
    await new Promise<void>((resolve) => {
      let timer: NodeJS.Timeout | undefined;
      const done = (): void => {
        if (timer) clearTimeout(timer);
        signal?.removeEventListener('abort', done);
        const index = task.waiters.indexOf(done);
        if (index >= 0) task.waiters.splice(index, 1);
        resolve();
      };
      task.waiters.push(done);
      signal?.addEventListener('abort', done, { once: true });
      timer = setTimeout(done, timeoutMs);
      timer.unref?.();
    });
    return cloneSnapshot(task.snapshot);
  }

  /**
   * 取消任务。
   * 处于 `unknown` 的任务无法真正终止进程，只能由调用方"确认放弃"，
   * 这是唯一允许把 unknown 推进到终态的操作。
   */
  async stopTask(taskId: string, reason = '用户取消后台任务'): Promise<boolean> {
    const task = this.tasks.get(taskId);
    if (!task) return false;
    if (task.snapshot.status === 'unknown') {
      task.stopRequested = true;
      this.settle(task, {
        status: 'cancelled',
        summary: `已确认放弃结果未知的后台任务：${reason}`,
        error: undefined,
      });
      return true;
    }
    if (isBackgroundTerminal(task.snapshot.status)) return false;
    task.stopRequested = true;
    task.controller.abort();
    return true;
  }

  /** 调度器用：任务是否仍然占用资源（unknown 也必须继续占用） */
  isActive(taskId: string): boolean {
    const task = this.tasks.get(taskId);
    if (!task) return false;
    return !isBackgroundTerminal(task.snapshot.status) || task.snapshot.status === 'unknown';
  }

  /** 是否存在结果未确认的后台任务（调度器据此拒绝执行新的命令） */
  hasUnknownTasks(): boolean {
    return [...this.tasks.values()].some((task) => task.snapshot.status === 'unknown');
  }

  hasPendingBlockingTasks(sessionId: string): boolean {
    return [...this.tasks.values()].some((task) => (
      task.snapshot.sessionId === sessionId
      && task.snapshot.blocking
      && (task.snapshot.status === 'queued' || task.snapshot.status === 'running')
    ));
  }

  drainNotifications(sessionId?: string): BackgroundNotification[] {
    return this.queue.drain(sessionId);
  }

  pendingNotificationCount(sessionId?: string): number {
    return this.queue.size(sessionId);
  }

  waitForNotification(sessionId: string | undefined, signal: AbortSignal, timeoutMs: number): Promise<BackgroundWaitOutcome> {
    return this.queue.waitForNext(sessionId, signal, timeoutMs);
  }

  /**
   * 从落盘记录恢复任务。
   * 上次退出时仍在排队/运行的任务无法确认副作用，一律标记为 `unknown`。
   */
  restore(): BackgroundTaskSnapshot[] {
    const records = this.store.readRecords();
    if (records.length === 0) return [];
    const latest = new Map<string, { type: string; snapshot: Record<string, unknown> }>();
    for (const record of records) {
      latest.set(record.taskId, { type: record.type, snapshot: record.snapshot });
    }
    const restored: BackgroundTaskSnapshot[] = [];
    for (const [taskId, entry] of latest) {
      if (this.tasks.has(taskId)) continue;
      const raw = entry.snapshot as unknown as BackgroundTaskSnapshot;
      if (!raw || typeof raw.sessionId !== 'string' || typeof raw.toolName !== 'string') continue;
      const unfinished = entry.type === 'queued' || entry.type === 'started';
      const snapshot: BackgroundTaskSnapshot = {
        ...raw,
        id: taskId,
        status: unfinished ? 'unknown' : raw.status,
        ...(unfinished
          ? {
              completedAt: Date.now(),
              error: '运行时已重启，无法确认该后台任务的进程状态与副作用；请先核对实际结果，不要直接重试。',
              summary: '结果未知：运行时重启时该后台任务仍在执行',
            }
          : {}),
      };
      const task: InternalTask = {
        snapshot,
        controller: new AbortController(),
        maxOutputBytes: this.maxOutputBytes,
        stopRequested: false,
        timedOut: false,
        // 允许 stopTask 把 unknown 推进到 cancelled（这是唯一的人工确认出口）
        settled: false,
        waiters: [],
        promise: Promise.resolve(),
      };
      this.tasks.set(taskId, task);
      restored.push(cloneSnapshot(snapshot));
    }
    return restored;
  }

  /** 关闭：终止全部未结束任务，并等待它们落盘（执行器不响应取消时不无限等待） */
  async close(): Promise<void> {
    this.closed = true;
    const tasks = [...this.tasks.values()].filter((task) => !isBackgroundTerminal(task.snapshot.status));
    for (const task of tasks) {
      task.stopRequested = true;
      task.controller.abort();
    }
    let timer: NodeJS.Timeout | undefined;
    const bounded = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, 5_000);
      timer.unref?.();
    });
    await Promise.race([Promise.allSettled(tasks.map((task) => task.promise)), bounded]);
    if (timer) clearTimeout(timer);
    this.queue.clear();
  }

  /* ---------------------------------------------------------------- */
  /* 内部实现                                                          */
  /* ---------------------------------------------------------------- */

  private pump(): void {
    while (this.running < this.maxConcurrentTasks && this.pendingStarts.length > 0) {
      const next = this.pendingStarts.shift()!;
      const task = this.tasks.get(next.taskId);
      if (!task || task.settled) {
        task?.startWaiter?.();
        continue;
      }
      this.running += 1;
      task.promise = this.runTask(task, next.input);
    }
  }

  private async runTask(task: InternalTask, input: BackgroundTaskStartInput): Promise<void> {
    const startWaiter = task.startWaiter;
    task.startWaiter = undefined;
    try {
      if (task.controller.signal.aborted) {
        this.settle(task, { status: 'cancelled', summary: '任务在开始执行前已被取消' });
        return;
      }
      task.snapshot.status = 'running';
      task.snapshot.startedAt = Date.now();
      this.persist(task, 'started');
      this.emit({
        type: 'background:started',
        taskId: task.snapshot.id,
        sessionId: task.snapshot.sessionId,
        ts: task.snapshot.startedAt,
      });

      task.timer = setTimeout(() => {
        task.timedOut = true;
        task.controller.abort();
      }, Math.max(1, input.timeoutMs));
      task.timer.unref?.();

      const result = await input.run(task.controller.signal, (chunk) => {
        this.appendOutput(task, chunk.text);
      });
      this.finishWithResult(task, result);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      const code = err && typeof err === 'object' && 'code' in err ? String((err as { code: unknown }).code) : '';
      if (task.timedOut) {
        this.settle(task, { status: 'timed_out', summary: `后台任务超时（${input.timeoutMs}ms）`, error: message });
      } else if (task.stopRequested || task.controller.signal.aborted || code === 'ABORTED') {
        this.settle(task, { status: 'cancelled', summary: '后台任务已取消', error: message });
      } else {
        this.settle(task, { status: 'failed', summary: `后台任务执行失败：${message}`, error: message });
      }
    } finally {
      if (task.timer) clearTimeout(task.timer);
      this.running = Math.max(0, this.running - 1);
      startWaiter?.();
      this.pump();
    }
  }

  private finishWithResult(task: InternalTask, result: BackgroundCommandResult): void {
    if (!result.streamed) {
      if (result.stdout) this.appendOutput(task, result.stdout);
      if (result.stderr) this.appendOutput(task, result.stderr);
    }
    const durationMs = result.durationMs;
    task.snapshot.durationMs = durationMs;
    task.snapshot.exitCode = result.code;
    if (result.signal !== undefined) task.snapshot.signal = result.signal;
    const label = task.snapshot.program
      ? `${task.snapshot.program}${task.snapshot.args?.length ? ` ${task.snapshot.args.join(' ')}` : ''}`
      : task.snapshot.toolName;

    if (result.aborted || task.stopRequested) {
      this.settle(task, { status: 'cancelled', summary: `后台任务已取消：${label}` });
      return;
    }
    if (result.timedOut || task.timedOut) {
      this.settle(task, {
        status: 'timed_out',
        summary: `后台任务超时：${label}`,
        error: `超过 ${formatMs(durationMs)} 仍未结束`,
      });
      return;
    }
    const exit = result.code === null ? `signal ${result.signal ?? 'unknown'}` : `退出码 ${result.code}`;
    const summary = `${label} ${exit}（用时 ${formatMs(durationMs)}）`;
    if (result.code === 0) {
      this.settle(task, { status: 'completed', summary });
    } else {
      this.settle(task, {
        status: 'failed',
        summary,
        error: `后台任务以非零退出码结束：${exit}`,
      });
    }
  }

  private appendOutput(task: InternalTask, text: string): void {
    if (!text) return;
    const written = this.store.appendOutput(task.snapshot.id, text, task.maxOutputBytes);
    task.snapshot.outputBytes = written.bytes;
    task.snapshot.outputTruncated = written.truncated;
    this.emit({
      type: 'background:output',
      taskId: task.snapshot.id,
      sessionId: task.snapshot.sessionId,
      bytes: written.bytes,
      truncated: written.truncated,
      ts: Date.now(),
    });
  }

  private settle(
    task: InternalTask,
    outcome: { status: BackgroundTaskStatus; summary: string; error?: string },
  ): void {
    if (task.settled) return;
    task.settled = true;
    if (task.timer) clearTimeout(task.timer);
    const now = Date.now();
    task.snapshot.status = outcome.status;
    task.snapshot.completedAt = now;
    task.snapshot.summary = outcome.summary;
    if (task.snapshot.startedAt) task.snapshot.durationMs ??= now - task.snapshot.startedAt;
    if (outcome.error) task.snapshot.error = outcome.error;
    else delete task.snapshot.error;

    this.persist(task, 'settled');
    this.emitTerminalEvent(task);
    this.queue.push({
      eventId: `${task.snapshot.id}:${outcome.status}:${now}`,
      taskId: task.snapshot.id,
      sessionId: task.snapshot.sessionId,
      toolName: task.snapshot.toolName,
      status: outcome.status,
      summary: outcome.summary,
      ...(task.snapshot.exitCode !== undefined ? { exitCode: task.snapshot.exitCode } : {}),
      ...(task.snapshot.outputPath ? { outputPath: task.snapshot.outputPath } : {}),
      ...(outcome.error ? { error: outcome.error } : {}),
      ts: now,
    });
    for (const waiter of [...task.waiters]) {
      task.waiters.splice(task.waiters.indexOf(waiter), 1);
      waiter();
    }
  }

  private emitTerminalEvent(task: InternalTask): void {
    const { id, sessionId, status, exitCode, summary, error } = task.snapshot;
    const ts = Date.now();
    if (status === 'completed') {
      this.emit({ type: 'background:completed', taskId: id, sessionId, status, ...(exitCode !== undefined ? { exitCode } : {}), summary: summary ?? '', ts });
      return;
    }
    if (status === 'cancelled') {
      this.emit({ type: 'background:cancelled', taskId: id, sessionId, ...(error ? { reason: error } : {}), ts });
      return;
    }
    if (status === 'timed_out') {
      this.emit({ type: 'background:timed_out', taskId: id, sessionId, timeoutMs: task.snapshot.durationMs ?? 0, ts });
      return;
    }
    this.emit({
      type: 'background:failed',
      taskId: id,
      sessionId,
      status,
      ...(exitCode !== undefined ? { exitCode } : {}),
      summary: summary ?? '',
      ...(error ? { error } : {}),
      ts,
    });
  }

  private persist(task: InternalTask, type: 'queued' | 'started' | 'settled'): void {
    this.store.appendRecord({
      v: 1,
      taskId: task.snapshot.id,
      type,
      ts: Date.now(),
      snapshot: { ...task.snapshot } as unknown as Record<string, unknown>,
    });
  }

  private emit(event: AgentEvent): void {
    try {
      this.onEvent?.(event);
    } catch (err) {
      this.logger?.warn('后台任务事件发送失败', {
        event: event.type,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
}

function cloneSnapshot(snapshot: BackgroundTaskSnapshot): BackgroundTaskSnapshot {
  return { ...snapshot, ...(snapshot.args ? { args: [...snapshot.args] } : {}) };
}
