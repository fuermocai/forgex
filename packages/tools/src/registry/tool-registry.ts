/**
 * ToolRegistry：工具定义的唯一注册表。
 *
 * 职责：
 *  - 注册时做静态校验（重名、必填字段、参数 schema 可转换）；
 *  - 对外提供 OpenAI function calling 所需的工具声明；
 *  - 调用前用 Zod 对模型输入做严格校验，绝不把原始 JSON 直接传给工具。
 *
 * 不负责：权限判定、审批、超时、审计、并发控制——这些由 Core 的
 * ToolDispatcher 统一处理，保证任何工具（包括未来扩展的插件工具）
 * 都无法绕过安全链路。
 */
import type { JsonValue, ToolDefinition } from '@forgex/shared';
import { ForgeError, zodToJsonSchema } from '@forgex/shared';
import type { ZodType } from 'zod';

export interface ToolSpec {
  type: 'function';
  function: {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  };
}

export type ToolParseResult =
  | { ok: true; data: unknown }
  | {
      ok: false;
      error: { code: string; message: string; details: JsonValue };
    };

/** 注册表内部统一使用擦除泛型的工具类型 */
export type RegisteredTool = ToolDefinition<unknown, JsonValue>;

export class ToolRegistry {
  private readonly tools = new Map<string, RegisteredTool>();

  constructor(initial: ReadonlyArray<ToolDefinition<never, JsonValue> | RegisteredTool> = []) {
    for (const tool of initial as ReadonlyArray<RegisteredTool>) this.register(tool);
  }

  register(tool: RegisteredTool): void {
    if (!tool || typeof tool !== 'object') {
      throw new ForgeError('CONFIG_INVALID', '工具定义不能为空');
    }
    if (!/^[a-z][a-z0-9_]{1,63}$/.test(tool.name)) {
      throw new ForgeError('CONFIG_INVALID', `工具名不合法: ${tool.name}（仅允许小写字母、数字、下划线）`);
    }
    if (this.tools.has(tool.name)) {
      throw new ForgeError('CONFIG_INVALID', `工具重复注册: ${tool.name}`);
    }
    if (!tool.description || tool.description.trim().length === 0) {
      throw new ForgeError('CONFIG_INVALID', `工具 ${tool.name} 缺少 description`);
    }
    if (!isZodType(tool.parameters)) {
      throw new ForgeError('CONFIG_INVALID', `工具 ${tool.name} 的 parameters 必须是 Zod schema`);
    }
    if (!Number.isFinite(tool.timeoutMs) || tool.timeoutMs <= 0) {
      throw new ForgeError('CONFIG_INVALID', `工具 ${tool.name} 的 timeoutMs 非法`);
    }
    // 上限不是"性能建议"，而是防止一次误配把调度器拖死：tools 的最大超时会独占
    // 一个并发槽，10 分钟的超时等于让整批调用排队（05·T5）。
    if (tool.timeoutMs > MAX_TOOL_TIMEOUT_MS) {
      throw new ForgeError(
        'CONFIG_INVALID',
        `工具 ${tool.name} 的 timeoutMs 超过上限 ${MAX_TOOL_TIMEOUT_MS}ms；长任务请改为后台任务或分步执行`,
      );
    }
    if (!Number.isFinite(tool.maxOutputBytes) || tool.maxOutputBytes <= 0) {
      throw new ForgeError('CONFIG_INVALID', `工具 ${tool.name} 的 maxOutputBytes 非法`);
    }
    if (tool.maxOutputBytes > MAX_TOOL_OUTPUT_BYTES) {
      throw new ForgeError(
        'CONFIG_INVALID',
        `工具 ${tool.name} 的 maxOutputBytes 超过上限 ${MAX_TOOL_OUTPUT_BYTES} 字节；大输出请落盘后分页读取`,
      );
    }
    if (tool.pathScope !== undefined && tool.pathScope !== 'filesystem' && tool.pathScope !== 'virtual') {
      throw new ForgeError('CONFIG_INVALID', `工具 ${tool.name} 的 pathScope 非法（仅允许 filesystem/virtual）`);
    }
    if (tool.commandPolicy !== undefined && !COMMAND_POLICIES.has(tool.commandPolicy)) {
      throw new ForgeError('CONFIG_INVALID', `工具 ${tool.name} 的 commandPolicy 非法（仅允许 local/managed/remote）`);
    }
    if (tool.commandPolicy === 'local' && typeof tool.getCommandFacts !== 'function') {
      throw new ForgeError('CONFIG_INVALID', `工具 ${tool.name} 声明 commandPolicy=local 但缺少 getCommandFacts`);
    }
    if (tool.denyInModes !== undefined) {
      const modes = tool.denyInModes as readonly unknown[];
      if (!Array.isArray(modes) || modes.length === 0 || modes.some((mode) => !PERMISSION_MODES.has(mode as string))) {
        throw new ForgeError('CONFIG_INVALID', `工具 ${tool.name} 的 denyInModes 非法（仅允许 readonly/standard/trusted/yolo）`);
      }
    }
    this.tools.set(tool.name, tool);
  }

  registerAll(tools: ReadonlyArray<RegisteredTool>): void {
    for (const tool of tools) this.register(tool);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get(name: string): RegisteredTool | undefined {
    return this.tools.get(name);
  }

  /** 取工具，不存在时抛 TOOL_NOT_FOUND（供 Dispatcher 使用） */
  require(name: string): RegisteredTool {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new ForgeError('TOOL_NOT_FOUND', `模型请求了未注册的工具: ${name}`, { details: { name } });
    }
    return tool;
  }

  list(): RegisteredTool[] {
    return [...this.tools.values()];
  }

  names(): string[] {
    return [...this.tools.keys()];
  }

  /**
   * 返回一个只包含指定工具名的新 ToolRegistry。
   * 不存在的工具名会被忽略（不抛错）；需要检测缺失时用 `subsetStrict`。
   *
   * 用途：按步骤/角色裁剪模型可见的工具集合，让模型只能看到白名单内的定义。
   * 不在白名单里的工具连 schema 都看不到 → 不可能发起 tool_call。
   * 这是"真正的强制约束"，不是靠 system prompt 请求模型自觉。
   */
  subset(allowed: ReadonlySet<string> | ReadonlyArray<string>): ToolRegistry {
    return this.subsetStrict(allowed).registry;
  }

  /**
   * 与 `subset` 相同，但会把白名单中不存在的工具名作为 `missing` 返回。
   * 步骤白名单拼错时，调用方可以据此 fail closed，而不是让工具静默变少。
   */
  subsetStrict(allowed: ReadonlySet<string> | ReadonlyArray<string>): {
    registry: ToolRegistry;
    missing: string[];
  } {
    const allowedSet = allowed instanceof Set ? allowed : new Set(allowed);
    const sub = new ToolRegistry();
    for (const tool of this.tools.values()) {
      if (allowedSet.has(tool.name)) sub.register(tool);
    }
    const missing = [...allowedSet].filter((name) => !this.tools.has(name));
    return { registry: sub, missing };
  }

  /** 生成模型可见的工具声明（参数已转换为 JSON Schema） */
  specs(): ToolSpec[] {
    return this.list().map((tool) => ({
      type: 'function' as const,
      function: {
        name: tool.name,
        description: tool.description,
        parameters: zodToJsonSchema(tool.parameters as ZodType),
      },
    }));
  }

  /**
   * 校验模型传入的参数。
   * 注意：模型输出的 arguments 是字符串，解析成 JSON 的工作由 Dispatcher 完成；
   * 本方法接收的已经是解析后的值。
   */
  parseInput(tool: RegisteredTool, raw: unknown): ToolParseResult {
    const result = tool.parameters.safeParse(raw);
    if (result.success) return { ok: true, data: result.data };

    const issues = result.error.issues.map((issue) => ({
      path: issue.path.join('.') || '(root)',
      message: issue.message,
      code: issue.code,
    }));
    return {
      ok: false,
      error: {
        code: 'TOOL_INVALID_INPUT',
        message: `工具 ${tool.name} 参数校验失败: ${issues.map((i) => `${i.path}: ${i.message}`).join('; ')}`,
        details: issues,
      },
    };
  }
}

function isZodType(value: unknown): value is ZodType {
  return typeof value === 'object' && value !== null && 'safeParse' in value && typeof (value as ZodType).safeParse === 'function';
}

const PERMISSION_MODES = new Set(['readonly', 'standard', 'trusted', 'yolo']);
const COMMAND_POLICIES = new Set(['local', 'managed', 'remote']);
/** 单次工具调用的超时上限（1 小时）：再长的活应该走后台任务 */
const MAX_TOOL_TIMEOUT_MS = 3_600_000;
/** 单次工具调用的输出上限（2 MiB）：超过必须落盘分页 */
const MAX_TOOL_OUTPUT_BYTES = 2 * 1024 * 1024;
