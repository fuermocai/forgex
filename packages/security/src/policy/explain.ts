/**
 * 生效权限策略解释（`forgex policy explain` 的数据源）。
 *
 * 目的：让"当前配置到底会放行什么"可以直接看到，而不是从 README 或
 * 多个配置项里推断。矩阵由 `PolicyEngine.evaluate()` 实际计算，避免文档与
 * 代码各写一份、随后漂移。
 *
 * 约束：
 *  - 只读、无副作用，不读取文件系统，也不改变 settings；
 *  - 所有模式都用同一份 settings 计算，只覆盖 `mode` 字段；
 *  - 这里展示的是策略判定，不是执行结果：`allow` 不代表沙箱可用。
 */
import type {
  PermissionMode,
  PolicyDecision,
  PolicySettings,
  RiskLevel,
} from '@forgex/shared';
import { PolicyEngine } from './policy-engine.js';

/** 输出结构版本；字段调整时递增，便于宿主脚本判断兼容性 */
export const POLICY_EXPLAIN_SCHEMA_VERSION = 1;

/** 模式顺序：由严到宽，与 CLI 的 `/mode`、Shift+Tab 保持一致 */
export const POLICY_EXPLAIN_MODE_ORDER: readonly PermissionMode[] = [
  'readonly',
  'standard',
  'trusted',
  'yolo',
];

export type PolicyCaseId =
  | 'read'
  | 'write_code'
  | 'write_other'
  | 'execute'
  | 'execute_unlisted'
  | 'privileged';

interface PolicyCaseDefinition {
  id: PolicyCaseId;
  label: string;
  tool: string;
  riskLevel: RiskLevel;
  /** 用于让白名单/受保护路径等基于 facts 的规则参与判定 */
  facts?: { program: string; args: string[] };
}

/**
 * 代表用例：覆盖四种风险级，并把 write 拆成"代码文件写入"与"其他写入"，
 * 因为 standard 模式对这两类的默认行为不同。
 *
 * 配置了 `allowedPrograms` 时额外拆出"白名单内 / 白名单外"两行：
 * 否则表格会在 trusted 下显示 execute=allow，而真实执行白名单外程序仍是 ask。
 *
 * `privileged_operation` 目前没有注册的内置工具，保留该行是为了展示
 * privileged 风险级在各模式下的判定，避免矩阵缺一档。
 */
function buildPolicyCases(settings: PolicySettings): PolicyCaseDefinition[] {
  const cases: PolicyCaseDefinition[] = [
    { id: 'read', label: '只读', tool: 'read_file', riskLevel: 'read' },
    { id: 'write_code', label: '代码文件写入', tool: 'edit_file', riskLevel: 'write' },
    { id: 'write_other', label: '其他写入', tool: 'apply_workspace_edit', riskLevel: 'write' },
  ];

  // 只有关闭命令审批时，白名单才会改变判定结果（allow → ask）；
  // 审批开启时 execute 本来就是 ask，拆两行只会制造噪音。
  if (settings.allowedPrograms.length > 0 && !settings.requireApprovalForExecute) {
    cases.push(
      {
        id: 'execute',
        label: '执行命令（白名单内）',
        tool: 'run_command',
        riskLevel: 'execute',
        facts: { program: settings.allowedPrograms[0]!, args: [] },
      },
      {
        id: 'execute_unlisted',
        label: '执行命令（白名单外）',
        tool: 'run_command',
        riskLevel: 'execute',
        facts: { program: 'forgex-unlisted-probe', args: [] },
      },
    );
  } else {
    cases.push({ id: 'execute', label: '执行命令', tool: 'run_command', riskLevel: 'execute' });
  }

  cases.push({ id: 'privileged', label: '高权限操作', tool: 'privileged_operation', riskLevel: 'privileged' });
  return cases;
}

export interface ExplainedPolicyCase {
  /** 用例标识 */
  case: PolicyCaseId;
  /** 给人看的场景名 */
  label: string;
  /** 代表工具名 */
  tool: string;
  riskLevel: RiskLevel;
  decision: PolicyDecision;
  reason: string;
  rule: string;
}

export interface ExplainedPolicyMode {
  mode: PermissionMode;
  cases: ExplainedPolicyCase[];
}

export interface PolicyExplanation {
  schemaVersion: number;
  /** 当前生效模式（settings.mode，已合并 --mode） */
  mode: PermissionMode;
  approval: {
    requireApprovalForWrite: boolean;
    requireApprovalForExecute: boolean;
  };
  /** 四种模式 × 代表用例；当前模式不单独标记，调用方按 `mode` 对照 */
  modes: ExplainedPolicyMode[];
  overrides: {
    /** 工具级 allow / ask / deny；优先于模式矩阵 */
    toolPolicies: Record<string, PolicyDecision>;
    /** 非空时，未列出的程序在非 yolo 模式下由 allow 降为 ask */
    allowedPrograms: string[];
    /** 写操作命中即拒绝 */
    protectedPaths: string[];
    /** 含硬拒绝程序与配置追加项 */
    deniedPrograms: string[];
    /** 对 argv.join(' ') 做正则匹配 */
    deniedArgPatterns: string[];
  };
  /** 给人看的补充说明；顺序稳定 */
  notes: string[];
}

/**
 * 计算生效权限矩阵。
 *
 * @param settings 运行时实际使用的策略配置（应包含默认值展开后的结果）
 * @param engine   可注入的 PolicyEngine，便于测试；默认新建一个无状态实例
 */
export function explainPolicy(settings: PolicySettings, engine: PolicyEngine = new PolicyEngine()): PolicyExplanation {
  const cases = buildPolicyCases(settings);
  const modes: ExplainedPolicyMode[] = POLICY_EXPLAIN_MODE_ORDER.map((mode) => ({
    mode,
    cases: cases.map((definition) => {
      const evaluation = engine.evaluate({
        tool: definition.tool,
        riskLevel: definition.riskLevel,
        ...(definition.facts ? { facts: definition.facts } : {}),
        settings: { ...settings, mode },
      });
      return {
        case: definition.id,
        label: definition.label,
        tool: definition.tool,
        riskLevel: definition.riskLevel,
        decision: evaluation.decision,
        reason: evaluation.reason,
        rule: evaluation.rule,
      };
    }),
  }));

  return {
    schemaVersion: POLICY_EXPLAIN_SCHEMA_VERSION,
    mode: settings.mode,
    approval: {
      requireApprovalForWrite: settings.requireApprovalForWrite,
      requireApprovalForExecute: settings.requireApprovalForExecute,
    },
    modes,
    overrides: {
      toolPolicies: { ...(settings.toolPolicies ?? {}) },
      allowedPrograms: [...settings.allowedPrograms],
      protectedPaths: [...settings.protectedPaths],
      deniedPrograms: [...settings.deniedPrograms],
      deniedArgPatterns: [...settings.deniedArgPatterns],
    },
    notes: buildNotes(settings),
  };
}

/** 生成稳定的说明文本；不重复矩阵里已有的逐格 reason */
function buildNotes(settings: PolicySettings): string[] {
  const notes: string[] = [];

  if (settings.requireApprovalForWrite) {
    notes.push(
      'requireApprovalForWrite=true：standard 模式下所有写入都需要人工审批，包括 write_file / edit_file / edit_file_hashline。',
    );
  } else {
    notes.push(
      'standard 默认免审批的写入只有 write_file / edit_file / edit_file_hashline；'
        + '其他写入工具（如 apply_workspace_edit、ssh_write_file、记忆写入）仍为 ask。',
    );
  }

  if (settings.requireApprovalForExecute) {
    notes.push('requireApprovalForExecute=true：standard 与 trusted 模式下命令执行需要人工审批；yolo 除外。');
  } else {
    notes.push(
      'requireApprovalForExecute=false：standard 与 trusted 模式下，命中 allowedPrograms（或白名单为空）的命令执行不再逐次询问；'
        + '白名单外的程序仍为 ask，yolo 仍受执行层的沙箱约束。',
    );
  }

  notes.push('allow 只表示"不需要审批"，不代表沙箱隔离；yolo 下 run_command 仍要求可用的 OS 沙箱，缺失时执行层会拒绝。');
  notes.push('受保护路径在非只读操作中无条件 deny，配置无法放宽：' + settings.protectedPaths.join('、') + '。');
  notes.push(`硬拒绝程序与配置黑名单共 ${settings.deniedPrograms.length} 项；命中即 deny，任何模式都不能放开。`);

  if (settings.allowedPrograms.length > 0) {
    if (settings.requireApprovalForExecute) {
      notes.push(
        `allowedPrograms 已配置 ${settings.allowedPrograms.length} 项，但命令审批开启，白名单不改变判定；`
          + '关闭 requireApprovalForExecute 后，白名单外程序由 allow 降为 ask。',
      );
    } else {
      notes.push(
        `allowedPrograms 已配置 ${settings.allowedPrograms.length} 项：矩阵拆成"白名单内 / 白名单外"两行；`
          + '白名单外的程序在非 yolo 模式下由 allow 降为 ask，而不是 deny。',
      );
    }
  } else {
    notes.push('allowedPrograms 为空：不按程序名降级，命令是否执行只由模式矩阵与黑名单决定。');
  }

  const toolPolicyEntries = Object.entries(settings.toolPolicies ?? {});
  if (toolPolicyEntries.length > 0) {
    const rendered = toolPolicyEntries.map(([tool, decision]) => `${tool}=${decision}`).join('、');
    notes.push(
      `工具级策略优先于模式矩阵：${rendered}。deny 强制拒绝，ask 强制审批，allow 只能把 ask 提升为 allow，不能放宽 deny。`,
    );
  }

  notes.push('高权限操作（privileged）是预留风险级：当前没有注册的内置工具命中该级，矩阵行用于说明各模式的默认边界。');
  notes.push('审批等待超时按拒绝处理；被拒绝的操作不会执行。');
  return notes;
}
