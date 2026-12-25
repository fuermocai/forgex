/**
 * ToolDispatcher：所有工具调用的唯一入口。
 *
 * 任何模型发起的 tool_call 都必须经过本类，顺序固定：
 *   参数解析 -> Zod 校验 -> 审计(tool_call) -> 策略判定 -> 审批 -> 执行 -> 限流截断 -> 审计(tool_result)
 *
 * 关键保证：
 *  - 无论成功、失败、拒绝、超时、取消，都会返回一个 ToolResult，
 *    保证每个 tool_call_id 都有对应的 tool 消息（协议不破坏）；
 *  - 工具内部异常不会冒泡到 Agent Loop；
 *  - 输出超过 maxOutputBytes 时截断而不是抛错；
 *  - 审批失败/超时一律按拒绝处理。
 */
import {
  ForgeError,
  byteLength,
  ellipsis,
  redactText,
  redactValue,
  stringifyJson,
  takeChars,
  truncateUtf8,
  uuid,
  type JsonValue,
  type Logger,
  type PolicySettings,
  type ResourceAccess,
  type ToolCall,
  type ToolContext,
  type TaskBudgetController,
  type ToolErrorInfo,
  type ToolOutcome,
  type ToolResult,
} from '@forgex/shared';
import {
  ApprovalManager,
  AuditLogger,
  CommandGuard,
  PolicyEngine,
  WorkspaceGuard,
  type PolicyFacts,
  type PolicyEvaluation,
} from '@forgex/security';
import type { RegisteredTool, ToolRegistry } from '@forgex/tools';
import type { EventBus } from '../events/event-bus.js';
import { resolve as resolvePath } from 'node:path';

export interface ToolDispatcherOptions {
  registry: ToolRegistry;
  settings: PolicySettings;
  workspace: WorkspaceGuard;
  approvals: ApprovalManager;
  audit: AuditLogger;
  events: EventBus;
  /** 相对路径基准；必须在 workspace 内 */
  cwd?: string;
  /** 同一批工具调用的最大并发，默认 3 */
  maxConcurrency?: number;
  logger?: Logger;
  /** 每次审批回调（用于指标统计） */
  onApproval?: () => void;
  /**
   * 后台任务状态查询（只读）。
   * 用途有两个：一是后台任务未结束时继续持有资源锁，二是存在结果未知的任务时
   * 拒绝执行新的命令，避免在副作用未确认的情况下继续写入。
   */
  backgroundTasks?: BackgroundTaskGate;
}

/** 调度器所需的最小后台任务视图（避免 core 内部产生构造依赖） */
export interface BackgroundTaskGate {
  isActive(taskId: string): boolean;
  hasUnknownTasks(): boolean;
}

interface ExecuteOptions {
  sessionId: string;
  signal: AbortSignal;
  /**
   * 严格的工具白名单（v0.5.0 P3 加固）。
   * 如果设置了这个集合，只有在集合里的工具名才会被执行。
   * 不在白名单里的工具 → 直接 TOOL_NOT_ALLOWED 拒绝，不审计（因为根本没执行）。
   * 空集合 = 禁止所有工具。不传 = 不做过滤（默认行为）。
   *
   * 用途：TaskPlanner 每步执行前传入 step.required_tools，
   *      让模型只能调用本步骤明确允许的工具。
   */
  allowedTools?: ReadonlySet<string>;
  /** Additional exact-file write restriction for a bounded repair. */
  allowedWritePaths?: ReadonlySet<string>;
  taskBudget?: TaskBudgetController;
}

const MAX_ARGUMENTS_BYTES = 64 * 1024;
const AUDIT_PREVIEW_CHARS = 2000;

export class ToolDispatcher {
  private readonly registry: ToolRegistry;
  private readonly settings: PolicySettings;
  private readonly workspace: WorkspaceGuard;
  private readonly approvals: ApprovalManager;
  private readonly audit: AuditLogger;
  private readonly events: EventBus;
  private readonly cwd: string;
  private readonly maxConcurrency: number;
  private readonly logger: Logger | undefined;
  private readonly onApproval: (() => void) | undefined;
  private readonly unresolvedResources = new Set<string>();
  /** 后台任务占用的资源：任务进入终态前一直持有，避免与后续调用冲突 */
  private readonly backgroundResources = new Map<string, ResourceAccess[]>();
  private readonly backgroundTasks: BackgroundTaskGate | undefined;
  private readonly policy = new PolicyEngine();
  private readonly commandGuard = new CommandGuard();

  constructor(options: ToolDispatcherOptions) {
    this.registry = options.registry;
    this.settings = options.settings;
    this.workspace = options.workspace;
    this.approvals = options.approvals;
    this.audit = options.audit;
    this.events = options.events;
    this.cwd = options.cwd ?? options.settings.workspaceRoots[0] ?? process.cwd();
    this.maxConcurrency = Math.max(1, options.maxConcurrency ?? 3);
    this.logger = options.logger;
    this.onApproval = options.onApproval;
    this.backgroundTasks = options.backgroundTasks;
  }

  /**
   * 已注册的工具名（只读快照）。
   *
   * 用途：执行前校验"计划/工作流节点声明的工具是否真的可用"。
   * 工具是条件注册的（ssh_inspect、lsp、dap_debug、browser_automation、
   * code_session、delegate_task、memory_*、background_* 取决于配置），
   * 声明了未注册工具的步骤，模型连工具定义都看不到，必然拿不到验收所需的
   * 外部证据。调用方应据此 fail closed，而不是跑到那一步才失败。
   */
  registeredToolNames(): readonly string[] {
    return this.registry.names();
  }

  /** 执行一批工具调用；返回顺序与入参 calls 一致 */
  async executeMany(calls: ReadonlyArray<ToolCall>, options: ExecuteOptions): Promise<ToolResult[]> {
    const results = new Array<ToolResult>(calls.length);
    let active = 0;
    const waiters: Array<() => void> = [];
    const acquire = async (): Promise<void> => {
      while (active >= this.maxConcurrency) await new Promise<void>((resolve) => waiters.push(resolve));
      active += 1;
    };
    const release = (): void => {
      active -= 1;
      waiters.shift()?.();
    };
    const scheduled: Array<{ accesses: ResourceAccess[]; promise: Promise<void> }> = [];
    for (let index = 0; index < calls.length; index += 1) {
      const accesses = await this.resourceAccesses(calls[index]!);
      const blockers = scheduled.filter((prior) => accessesConflict(prior.accesses, accesses)).map((prior) => prior.promise);
      const promise = (async (): Promise<void> => {
        await Promise.all(blockers);
        await acquire();
        try {
          results[index] = await this.execute(calls[index]!, options);
        } finally {
          release();
        }
      })();
      scheduled.push({ accesses, promise });
    }
    await Promise.all(scheduled.map((item) => item.promise));
    // 所有 index 都会被填充；若 workers 为空（calls 为空）直接返回空数组
    return results;
  }

  /**
   * 并发调度用的资源声明。任何"算不出来"的情况都必须按独占资源处理：
   * 解析失败 / 工具未声明，都不能当成"无冲突"放行，否则两个写操作会被并发执行。
   */
  private async resourceAccesses(call: ToolCall): Promise<ResourceAccess[]> {
    const tool = this.registry.get(call.function.name);
    if (!tool) return [{ resource: '*', mode: 'exclusive' }];
    if (!tool.getResourceAccess) {
      return tool.riskLevel === 'read' ? [] : [{ resource: '*', mode: 'exclusive' }];
    }
    try {
      const parsed = this.registry.parseInput(tool, parseArguments(call.function.arguments));
      if (!parsed.ok) return [{ resource: '*', mode: 'exclusive' }];
      return await this.resolveResourceAccesses(tool, parsed.data);
    } catch {
      return [{ resource: '*', mode: 'exclusive' }];
    }
  }

  async execute(call: ToolCall, options: ExecuteOptions): Promise<ToolResult> {
    const started = Date.now();
    const { sessionId, signal } = options;
    const toolName = call.function.name;

    // [P3] 强制工具白名单过滤 —— 事前拦截，不审计（因为根本没执行）
    if (options.allowedTools && !options.allowedTools.has(toolName)) {
      return makeToolNotAllowedResult(toolName, options.allowedTools);
    }

    const tool = this.registry.get(toolName);

    // 1. 解析参数（失败也必须有 tool_result）
    let parsedInput: unknown = {};
    let parseError: ForgeError | null = null;
    try {
      parsedInput = parseArguments(call.function.arguments);
    } catch (err) {
      parseError = new ForgeError('TOOL_INVALID_INPUT', err instanceof Error ? err.message : String(err));
    }

    const safeInput = redactValue(parsedInput) as JsonValue;

    // 2. 审计 tool_call，拿到本次调用的 auditId
    const auditId = await this.audit.record({
      type: 'tool_call',
      sessionId,
      callId: call.id,
      tool: toolName,
      riskLevel: tool?.riskLevel,
      input: safeInput,
      actor: 'agent',
    });

    this.events.emit({
      type: 'tool:start',
      callId: call.id,
      name: toolName,
      input: safeInput,
      ts: Date.now(),
    });

    if (parseError) {
      return this.finalize({
        call,
        sessionId,
        auditId,
        started,
        tool,
        outcome: {
          ok: false,
          summary: `工具 ${toolName} 参数不是合法 JSON: ${parseError.message}`,
          error: { code: 'TOOL_INVALID_INPUT', message: parseError.message },
        },
      });
    }

    if (!tool) {
      return this.finalize({
        call,
        sessionId,
        auditId,
        started,
        outcome: {
          ok: false,
          summary: `模型请求了未注册的工具: ${toolName}`,
          error: { code: 'TOOL_NOT_FOUND', message: `未注册的工具: ${toolName}`, details: { tool: toolName } },
        },
      });
    }

    // 3. Zod 校验
    const parsed = this.registry.parseInput(tool, parsedInput);
    if (!parsed.ok) {
      return this.finalize({
        call,
        sessionId,
        auditId,
        started,
        tool,
        outcome: { ok: false, summary: parsed.error.message, error: parsed.error },
      });
    }

    // Narrow, additive restriction; never replaces normal policy or approval.
    if(options.allowedWritePaths && tool.riskLevel!=='read'){
      let allowed=false;
      try{
        if(['edit_file','edit_file_hashline'].includes(toolName)&&isRecord(parsed.data)&&typeof parsed.data.path==='string'){
          const canon=(p:string)=>process.platform==='win32'?p.toLowerCase():p;
          const actual=canon(await this.workspace.resolve(parsed.data.path,'write',this.cwd));
          const approved=await Promise.all([...options.allowedWritePaths].map(async p=>canon(await this.workspace.resolve(p,'write',this.cwd))));
          allowed=approved.includes(actual);
        }
      }catch{/* fail closed */}
      if(!allowed)return this.finalize({call,sessionId,auditId,started,tool,outcome:{ok:false,summary:'Repair write outside approved source target',error:{code:'POLICY_DENIED',message:'Repair write outside approved source target'}}});
    }
    const resourceAccesses = await this.executionResourceAccesses(tool, parsed.data);
    if (accessesConflict(resourceAccesses, [...this.unresolvedResources].map((resource) => ({ resource, mode: 'read' as const })))) {
      return this.finalize({
        call, sessionId, auditId, started, tool,
        outcome: { ok: false, summary: '同一资源存在尚未确认结束的工具操作，已阻止本次调用；请先核对副作用状态。', error: { code: 'TOOL_FAILED', message: 'Resource outcome is unknown', retryable: false, outcomeUnknown: true } },
      });
    }
    const backgroundBlocker = this.backgroundConflict(tool, resourceAccesses);
    if (backgroundBlocker) {
      return this.finalize({
        call, sessionId, auditId, started, tool,
        outcome: {
          ok: false,
          summary: backgroundBlocker.message,
          error: { code: backgroundBlocker.code, message: backgroundBlocker.message, retryable: true },
        },
      });
    }

    try {
      // 4. 预解析路径：写操作在审批前就暴露越界问题
      const ctx: ToolContext = {
        sessionId,
        workspaceRoot: this.settings.workspaceRoots[0] ?? this.cwd,
        cwd: this.cwd,
        signal,
        auditId,
        workspace: this.workspace,
        policy: this.settings,
        ...(options.taskBudget ? { taskBudget: options.taskBudget } : {}),
      };
      const facts = collectFacts(tool.name, parsed.data);
      const approvalPaths = tool.getApprovalPaths?.(parsed.data, ctx);
      if (approvalPaths && approvalPaths.length > 0) facts.paths = [...(facts.paths ?? []), ...approvalPaths];
      const precheck = await this.precheckPaths(tool, facts);
      if (precheck) return await this.finalize({ call, sessionId, auditId, started, tool, outcome: precheck });

      // 5. 策略判定（run_command 额外做结构校验）
      let evaluation = this.evaluate(tool, parsed.data, facts);
      if (tool.alwaysRequireApproval && this.settings.mode !== 'yolo' && evaluation.decision !== 'deny') {
        evaluation = {
          decision: 'ask',
          reason: '该工具按安全设计要求每次调用都需人工审批',
          rule: 'tool_requires_approval',
        };
      }
      await this.audit.record({
        type: 'policy_decision',
        sessionId,
        callId: call.id,
        tool: tool.name,
        riskLevel: tool.riskLevel,
        decision: evaluation.decision,
        reason: evaluation.reason,
        meta: { rule: evaluation.rule },
        actor: 'system',
      });

      if (evaluation.decision === 'deny') {
        return await this.finalize({
          call,
          sessionId,
          auditId,
          started,
          tool,
          outcome: {
            ok: false,
            summary: `策略拒绝执行 ${tool.name}: ${evaluation.reason}`,
            error: {
              code: 'POLICY_DENIED',
              message: evaluation.reason,
              details: { rule: evaluation.rule },
            },
          },
        });
      }

      // 6. 审批
      if (evaluation.decision === 'ask') {
        const decision = await this.requestApproval(tool, evaluation, safeInput, parsed.data, ctx, call, sessionId, signal);
        this.onApproval?.();
        if (decision !== 'approved') {
          const message = decision === 'timeout' ? '审批超时，已按拒绝处理' : '用户拒绝了该操作';
          return await this.finalize({
            call,
            sessionId,
            auditId,
            started,
            tool,
            outcome: {
              ok: false,
              summary: `未获得审批，${tool.name} 未执行：${message}`,
              error: { code: 'APPROVAL_DENIED', message },
            },
          });
        }
      }

      if (signal.aborted) {
        return await this.finalize({
          call,
          sessionId,
          auditId,
          started,
          tool,
          outcome: {
            ok: false,
            summary: `${tool.name} 未执行：操作已取消`,
            error: { code: 'ABORTED', message: '用户取消了操作' },
          },
        });
      }

      // 7. 执行（超时/取消都会终止等待）
      const outcome = await this.runWithDeadline(tool, parsed.data, ctx, signal);
      if (outcome.ok && outcome.backgroundTaskId) {
        // 后台任务在真正结束前继续持有资源锁：避免"编译用的是旧代码"这类语义错位
        this.backgroundResources.set(outcome.backgroundTaskId, resourceAccesses);
      }

      return await this.finalize({ call, sessionId, auditId, started, tool, outcome });
    } catch (err) {
      // 兜底：工具层未捕获的异常也不能让 Agent 崩溃
      this.logger?.error('工具调用异常', {
        tool: tool.name,
        error: err instanceof Error ? err.message : String(err),
      });
      return await this.finalize({
        call,
        sessionId,
        auditId,
        started,
        tool,
        outcome: {
          ok: false,
          summary: `工具 ${tool.name} 执行异常: ${err instanceof Error ? err.message : String(err)}`,
          error: { code: 'TOOL_FAILED', message: err instanceof Error ? err.message : String(err) },
        },
      });
    }
  }

  /** 写操作与命令 cwd 的提前边界检查 */
  private async precheckPaths(
    tool: RegisteredTool,
    facts: PolicyFacts,
  ): Promise<ToolOutcome<JsonValue> | null> {
    const paths = facts.paths ?? [];
    if (paths.length === 0) {
      // 本地写工具必须能给出具体路径：否则审批前无法验证越界，直接拒绝（fail closed）。
      // 不落本地文件的写工具（记忆库、远端主机）用 pathScope: 'virtual' 显式豁免。
      if (tool.riskLevel === 'write' && (tool.pathScope ?? 'filesystem') === 'filesystem') {
        return {
          ok: false,
          summary: `工具 ${tool.name} 声明为本地文件写入，但没有给出可校验的目标路径，已拒绝执行。`,
          error: {
            code: 'POLICY_DENIED',
            message: `写工具 ${tool.name} 未声明具体目标路径，无法在工作区外越界前完成校验`,
            details: { rule: 'write_path_undeclared' },
          },
        };
      }
      return null;
    }
    const mode = tool.riskLevel === 'write' ? 'write' : 'read';
    for (const target of paths) {
      try {
        await this.workspace.resolve(target, mode, this.cwd);
      } catch (err) {
        const code = err instanceof ForgeError ? err.code : 'WORKSPACE_ESCAPE';
        const message = err instanceof Error ? err.message : String(err);
        return { ok: false, summary: message, error: { code, message } };
      }
    }
    return null;
  }

  /**
   * 后台任务造成的执行前置拒绝。
   *
   * 两类情况：
   *  1. 有任务结果未确认（unknown）——除了 background_* 管理工具，其他非只读调用一律拒绝，
   *     避免在外部副作用未知时继续写入；
   *  2. 后台任务仍在占用资源——冲突调用被拒绝，并提示用 background_wait / background_stop。
   *
   * background_* 工具必须始终放行，否则模型没有任何出口去核对或取消任务。
   */
  private backgroundConflict(
    tool: RegisteredTool,
    accesses: ReadonlyArray<ResourceAccess>,
  ): { code: string; message: string } | null {
    if (!this.backgroundTasks || tool.name.startsWith('background_')) return null;

    if (this.backgroundTasks.hasUnknownTasks()) {
      const readOnly = tool.riskLevel === 'read' && accesses.every((access) => access.mode === 'read');
      if (!readOnly) {
        return {
          code: 'BACKGROUND_OUTCOME_UNKNOWN',
          message: '存在结果未确认的后台任务：请先用 background_list / background_output 核对实际状态，确认无误后再继续；若确认放弃请显式调用 background_stop。',
        };
      }
    }

    for (const [taskId, held] of [...this.backgroundResources]) {
      if (!this.backgroundTasks.isActive(taskId)) {
        this.backgroundResources.delete(taskId);
        continue;
      }
      if (accessesConflict(held, accesses)) {
        return {
          code: 'BACKGROUND_TASK_RUNNING',
          message: `后台任务 ${taskId} 仍在该资源上执行；请先用 background_wait 等待完成，或用 background_stop 取消，再执行会读写同一资源的操作。`,
        };
      }
    }
    return null;
  }

  private evaluate(tool: RegisteredTool, input: unknown, facts: PolicyFacts): PolicyEvaluation {
    if (tool.riskLevel === 'execute') {
      // 执行语义必须显式声明：不再靠工具名或输入字段名猜"这是不是本地命令"
      const kind = tool.commandPolicy;
      if (!kind) {
        return {
          decision: 'deny',
          reason: `执行类工具 ${tool.name} 未声明执行语义（local/managed/remote），拒绝执行`,
          rule: 'execute_tool_undeclared',
        };
      }
      if (kind === 'local') {
        let command: { program: string; args?: readonly string[]; cwd?: string } | null = null;
        try {
          command = tool.getCommandFacts?.(input as never) ?? null;
        } catch (err) {
          return {
            decision: 'deny',
            reason: `无法从输入推导命令事实: ${err instanceof Error ? err.message : String(err)}`,
            rule: 'execute_tool_undeclared',
          };
        }
        if (!command || typeof command.program !== 'string' || command.program.trim().length === 0) {
          return {
            decision: 'deny',
            reason: `工具 ${tool.name} 声明为本地命令执行，但没有给出可校验的 program`,
            rule: 'execute_tool_undeclared',
          };
        }
        return this.commandGuard.check(
          {
            program: command.program,
            args: [...(command.args ?? [])],
            ...(command.cwd ? { cwd: command.cwd } : {}),
          },
          this.settings,
        );
      }
    }
    return this.policy.evaluate({
      tool: tool.name,
      riskLevel: tool.riskLevel,
      facts,
      settings: this.settings,
      ...(tool.denyInModes ? { denyInModes: tool.denyInModes } : {}),
      ...(tool.tags ? { tags: tool.tags } : {}),
    });
  }

  private async requestApproval(
    tool: RegisteredTool,
    evaluation: PolicyEvaluation,
    safeInput: JsonValue,
    parsedInput: unknown,
    ctx: ToolContext,
    call: ToolCall,
    sessionId: string,
    signal: AbortSignal,
  ): Promise<'approved' | 'denied' | 'timeout'> {
    const request = {
      id: uuid(),
      tool: tool.name,
      riskLevel: tool.riskLevel,
      reason: evaluation.reason,
      input: safeInput,
      preview: buildPreview(tool, safeInput, parsedInput, ctx),
      isolationNote: approvalIsolationNote(tool),
      ...(tool.requireCompleteApprovalPreview ? { previewMustBeReviewed: true } : {}),
    };
    this.events.emit({ type: 'approval:required', request, ts: Date.now() });
    const decision = await this.approvals.request(request, signal);
    this.events.emit({
      type: 'approval:resolved',
      id: request.id,
      decision: decision === 'approved' ? 'approved' : decision === 'timeout' ? 'timeout' : 'denied',
      ts: Date.now(),
    });
    await this.audit.record({
      type: 'approval',
      sessionId,
      callId: call.id,
      tool: tool.name,
      riskLevel: tool.riskLevel,
      decision: decision === 'approved' ? 'approved' : decision === 'timeout' ? 'timeout' : 'denied',
      reason: evaluation.reason,
      actor: 'user',
    });
    return decision;
  }

  /** 执行工具并强制超时/取消上限 */
  private async runWithDeadline(
    tool: RegisteredTool,
    input: unknown,
    ctx: ToolContext,
    signal: AbortSignal,
  ): Promise<ToolOutcome<JsonValue>> {
    let timer: NodeJS.Timeout | undefined;
    let onAbort: (() => void) | undefined;
    const toolController = new AbortController();

    const timeoutPromise = new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => {
        toolController.abort();
        reject(new ForgeError('TOOL_TIMEOUT', `工具 ${tool.name} 执行超过 ${tool.timeoutMs}ms`, { retryable: true }));
      }, tool.timeoutMs);
      timer.unref?.();
    });

    const abortPromise = new Promise<never>((_resolve, reject) => {
      onAbort = () => {
        toolController.abort();
        reject(new ForgeError('ABORTED', '工具执行已被取消'));
      };
      if (signal.aborted) onAbort();
      else signal.addEventListener('abort', onAbort, { once: true });
    });

    const execution = Promise.resolve().then(() => {
      if (toolController.signal.aborted) throw new ForgeError('ABORTED', '工具执行已被取消');
      return tool.execute(input, { ...ctx, signal: toolController.signal });
    });
    // 防止超时/取消后工具仍 reject 造成 unhandledRejection
    execution.catch(() => undefined);
    let settledOutcome: ToolOutcome<JsonValue> | undefined;
    execution.then((outcome) => { settledOutcome = outcome; }, () => undefined);

    try {
      return await Promise.race([execution, timeoutPromise, abortPromise]);
    } catch (err) {
      const code = err instanceof ForgeError ? err.code : 'TOOL_FAILED';
      const message = err instanceof Error ? err.message : String(err);
      if (code === 'TOOL_TIMEOUT' || code === 'ABORTED') {
        toolController.abort();
        await waitForSettlement(execution, 1_000);
        const confirmedCancelled = settledOutcome?.ok === false && settledOutcome.error.code === 'ABORTED';
        const outcomeUnknown = !confirmedCancelled;
        if (outcomeUnknown) {
          const accesses = await this.executionResourceAccesses(tool, input);
          for (const access of accesses) this.unresolvedResources.add(access.resource);
        }
        return {
          ok: false,
          summary: outcomeUnknown
            ? `${tool.name} 已超时或取消，但无法确认副作用是否完成；请先核对状态再重试。`
            : `${tool.name} 已确认取消。`,
          error: { code, message, retryable: false, outcomeUnknown },
        };
      }
      return {
        ok: false,
        summary: `${tool.name} 执行失败: ${message}`,
        error: { code, message },
      };
    } finally {
      if (timer) clearTimeout(timer);
      if (onAbort) signal.removeEventListener('abort', onAbort);
    }
  }

  private async resolveResourceAccesses(tool: RegisteredTool, input: unknown): Promise<ResourceAccess[]> {
    if (!tool.getResourceAccess) return [];
    try {
      return await Promise.all(tool.getResourceAccess(input as never).map(async (access) => {
        if (access.resource === '*') return access;
        const mode = access.mode === 'read' ? 'read' : 'write';
        const resolved = await this.workspace.resolve(access.resource, mode, this.cwd).catch(() => resolvePath(this.cwd, access.resource));
        return { ...access, resource: process.platform === 'win32' ? resolved.toLowerCase() : resolved };
      }));
    } catch {
      return [{ resource: '*', mode: 'exclusive' }];
    }
  }

  private async executionResourceAccesses(tool: RegisteredTool, input: unknown): Promise<ResourceAccess[]> {
    const accesses = await this.resolveResourceAccesses(tool, input);
    if (accesses.length > 0 || tool.riskLevel === 'read') return accesses;
    return [{ resource: '*', mode: 'exclusive' }];
  }

  /** 统一出口：限流截断、审计、事件、结果封装 */
  private async finalize(params: {
    call: ToolCall;
    sessionId: string;
    auditId: string;
    started: number;
    tool?: RegisteredTool;
    outcome: ToolOutcome<JsonValue>;
  }): Promise<ToolResult> {
    const { call, sessionId, auditId, started, tool, outcome } = params;
    const limited = limitOutcome(outcome, tool?.maxOutputBytes ?? 64 * 1024);
    const durationMs = Date.now() - started;
    const bytes = byteLength(
      stringifyJson({ summary: limited.summary, data: limited.data, error: limited.error }),
    );
    const backgroundTaskId = outcome.ok ? outcome.backgroundTaskId : undefined;
    const executionState: NonNullable<ToolResult['executionState']> = !limited.ok && limited.error?.outcomeUnknown
      ? 'outcome_unknown'
      : !limited.ok && limited.error?.code === 'ABORTED'
        ? 'cancelled'
        : !limited.ok && limited.error?.code === 'TOOL_TIMEOUT'
          ? 'timed_out'
          : 'completed';

    const result: ToolResult = {
      ok: limited.ok,
      summary: limited.summary,
      ...(limited.ok && limited.data !== undefined ? { data: limited.data } : {}),
      ...(!limited.ok ? { error: limited.error } : {}),
      ...(backgroundTaskId ? { backgroundTaskId } : {}),
      executionState,
      truncated: limited.truncated,
      durationMs,
      bytes,
      auditId,
    };

    await this.audit.record({
      type: 'tool_result',
      sessionId,
      callId: call.id,
      tool: limited.ok ? call.function.name : tool?.name ?? call.function.name,
      riskLevel: tool?.riskLevel,
      ok: limited.ok,
      durationMs,
      reason: redactText(takeChars(limited.summary, 500)),
      output: {
        summary: redactText(takeChars(limited.summary, 500)),
        truncated: limited.truncated,
        bytes,
        ...(limited.ok && limited.data !== undefined
          ? { preview: takeChars(stringifyJson(redactValue(limited.data)), AUDIT_PREVIEW_CHARS) }
          : {}),
        ...(!limited.ok ? { error: redactValue(limited.error) } : {}),
      } as unknown as JsonValue,
      meta: { bytes, truncated: limited.truncated },
    });

    this.events.emit({
      type: 'tool:end', callId: call.id, name: call.function.name, result, ts: Date.now(),
      ...(outcome.ok && outcome.fileChanges?.length ? { fileChanges: outcome.fileChanges } : {}),
    });
    return result;
  }
}

/* ------------------------------------------------------------------ */
/* 辅助函数                                                            */
/* ------------------------------------------------------------------ */

function makeToolNotAllowedResult(toolName: string, allowed: ReadonlySet<string>): ToolResult {
  return {
    ok: false,
    summary: `TOOL_NOT_ALLOWED: 本步骤只允许 [${[...allowed].join(', ')}]，但模型请求了 ${toolName}`,
    truncated: false,
    durationMs: 0,
    bytes: 0,
    auditId: `blocked_${Date.now()}_${Math.random().toString(36).slice(2, 6)}`,
  };
}

function parseArguments(raw: string | undefined): unknown {
  const text = raw ?? '';
  if (byteLength(text) > MAX_ARGUMENTS_BYTES) {
    throw new ForgeError('TOOL_INVALID_INPUT', `工具参数超过 ${MAX_ARGUMENTS_BYTES} 字节`);
  }
  const trimmed = text.trim();
  if (trimmed.length === 0) return {};
  try {
    return JSON.parse(trimmed) as unknown;
  } catch (err) {
    throw new ForgeError('TOOL_INVALID_INPUT', `参数不是合法 JSON: ${err instanceof Error ? err.message : String(err)}`);
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** 从工具入参中提取策略判定所需的路径/程序信息 */
function collectFacts(toolName: string, input: unknown): PolicyFacts {
  const record = isRecord(input) ? input : {};
  const paths: string[] = [];
  for (const key of ['path', 'file', 'filePath', 'target']) {
    const value = record[key];
    if (typeof value === 'string' && value.trim().length > 0) paths.push(value);
  }
  if (Array.isArray(record.paths)) {
    for (const value of record.paths) {
      if (typeof value === 'string' && value.trim().length > 0) paths.push(value);
    }
  }
  if (paths.length > 0) return { paths };
  return {};
}

function buildPreview(tool: RegisteredTool, input: JsonValue, parsedInput: unknown, ctx: ToolContext): string {
  if (tool.getApprovalPreview) {
    if (tool.requireCompleteApprovalPreview) {
      let rawPreview: string;
      try {
        rawPreview = tool.getApprovalPreview(parsedInput, ctx);
      } catch (error) {
        throw new ForgeError('TOOL_FAILED', `无法生成完整审批预览，已拒绝执行：${error instanceof Error ? error.message : String(error)}`);
      }
      const visiblePreview = sanitizeApprovalPreview(rawPreview);
      const maxChars = tool.maxApprovalPreviewChars;
      if (!Number.isInteger(maxChars) || (maxChars ?? 0) < 1) {
        throw new ForgeError('TOOL_FAILED', '完整审批预览未配置有效大小上限，已拒绝执行');
      }
      if (visiblePreview.length > maxChars!) {
        throw new ForgeError('TOOL_FAILED', `完整审批预览超过 ${maxChars} 字符，无法安全展示，已拒绝执行`);
      }
      if (redactText(visiblePreview) !== visiblePreview) {
        throw new ForgeError('TOOL_FAILED', '完整审批预览包含需要脱敏的内容，无法核对实际执行内容，已拒绝执行');
      }
      return visiblePreview;
    }
    try {
      return sanitizeApprovalPreview(redactText(takeChars(tool.getApprovalPreview(parsedInput, ctx), 8_000)));
    } catch (error) {
      return `审批预览不可用：${error instanceof Error ? error.message : String(error)}`;
    }
  }
  const toolName = tool.name;
  const record = isRecord(input) ? input : {};
  if (toolName === 'run_command') {
    const program = typeof record.program === 'string' ? record.program : '';
    const args = Array.isArray(record.args) ? record.args.map(String) : [];
    return sanitizeApprovalPreview(`${program} ${args.map((arg) => (/\s/.test(arg) ? JSON.stringify(arg) : arg)).join(' ')}`.trim());
  }
  if (toolName === 'edit_file' || toolName === 'read_file') {
    const path = typeof record.path === 'string' ? record.path : '(unknown)';
    return sanitizeApprovalPreview(toolName === 'edit_file' ? `将修改文件: ${path}${Array.isArray(record.edits)?`（批量精确编辑 ${record.edits.length} 项）`:''}` : `将读取文件: ${path}`);
  }
  if (typeof record.path === 'string') return sanitizeApprovalPreview(`目标: ${record.path}`);
  return '';
}

function sanitizeApprovalPreview(value: string): string {
  return value
    .replace(/\u001b/g, '\\x1b')
    .replace(/[\u0000-\u0008\u000b-\u001f\u007f]/g, (character) => `\\x${character.charCodeAt(0).toString(16).padStart(2, '0')}`)
    .replace(/[\u202a-\u202e\u2066-\u2069]/g, (character) => `\\u${character.charCodeAt(0).toString(16)}`);
}

/**
 * 审批时展示的隔离级别说明（审计项 17·R5）。
 *
 * 审批与沙箱是两个独立机制：批准回答的是"我同意这次动作"，不回答"它在什么隔离下执行"。
 * dispatcher 层拿不到确切的沙箱决策（由 run_command 内部路由），所以这里不做断言，
 * 只把它指向唯一可信来源 `forgex sandbox`，避免把"我批了"理解成"它被沙箱住了"。
 */
function approvalIsolationNote(tool: RegisteredTool): string {
  if (tool.riskLevel === 'execute') {
    return '批准 ≠ 隔离：命令仍以当前用户身份运行，隔离级别取决于本机沙箱能力（用 forgex sandbox 查看），审批不会提升隔离。';
  }
  return '批准 ≠ 隔离：文件操作仍受工作区校验约束，进程本身没有被 OS 沙箱包裹。';
}

/** limitOutcome 的返回结构：可辨识字段被"拍平"，便于 finalize 统一组装 */
interface LimitedOutcome {
  ok: boolean;
  summary: string;
  data?: JsonValue;
  error?: ToolErrorInfo;
  truncated: boolean;
}

/**
 * 输出限流：整体序列化超过 maxBytes 时，把 data 替换为截断预览。
 * 这样既保住"结构合法"，也让模型知道内容被截断。
 */
function limitOutcome(outcome: ToolOutcome<JsonValue>, maxBytes: number): LimitedOutcome {
  const raw = outcome.ok
    ? stringifyJson({ summary: outcome.summary, data: outcome.data })
    : stringifyJson({ summary: outcome.summary, error: outcome.error });

  if (byteLength(raw) <= maxBytes) {
    return outcome.ok
      ? {
          ok: true,
          summary: outcome.summary,
          ...(outcome.data !== undefined ? { data: outcome.data } : {}),
          truncated: outcome.truncated === true,
        }
      : {
          ok: false,
          summary: outcome.summary,
          error: outcome.error,
          truncated: false,
        };
  }

  if (outcome.ok) {
    const preview = truncateUtf8(stringifyJson(outcome.data ?? null), Math.floor(maxBytes * 0.7)).text;
    return {
      ok: true,
      summary: ellipsis(`${outcome.summary}（输出超过 ${maxBytes} 字节已截断）`, 400),
      data: { note: '输出被截断', preview } as JsonValue,
      truncated: true,
    };
  }

  const detailPreview = truncateUtf8(stringifyJson(outcome.error.details ?? null), Math.floor(maxBytes * 0.5)).text;
  return {
    ok: false,
    summary: ellipsis(outcome.summary, 400),
    error: {
      code: outcome.error.code,
      message: ellipsis(outcome.error.message, 1000),
      retryable: outcome.error.retryable,
      outcomeUnknown: outcome.error.outcomeUnknown,
      details: { preview: detailPreview, truncated: true } as JsonValue,
    },
    truncated: true,
  };
}

function accessesConflict(left: ReadonlyArray<ResourceAccess>, right: ReadonlyArray<ResourceAccess>): boolean {
  return left.some((a) => right.some((b) => (
    resourceOverlap(a.resource, b.resource)
    && (a.mode !== 'read' || b.mode !== 'read')
  )));
}

async function waitForSettlement(promise: Promise<unknown>, timeoutMs: number): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([
    promise.then(() => undefined, () => undefined),
    new Promise<void>((resolve) => { timer = setTimeout(resolve, timeoutMs); }),
  ]);
  if (timer) clearTimeout(timer);
}

function resourceOverlap(left: string, right: string): boolean {
  if (left === '*' || right === '*' || left === right) return true;
  const leftPrefix = left.endsWith(process.platform === 'win32' ? '\\' : '/') ? left : `${left}${process.platform === 'win32' ? '\\' : '/'}`;
  const rightPrefix = right.endsWith(process.platform === 'win32' ? '\\' : '/') ? right : `${right}${process.platform === 'win32' ? '\\' : '/'}`;
  return left.startsWith(rightPrefix) || right.startsWith(leftPrefix);
}
