/**
 * 生效权限策略解释（`forgex policy explain` 的数据源）。
 *
 * 目的：让"当前配置到底会放行什么"可以直接看到，而不是从 README 或
 * 多个配置项里推断。矩阵由 `PolicyEngine.evaluate()` 实际计算，避免文档与
 * 代码各写一份、随后漂移。
 *
 * 约束：
 *  - 只读、无副作用，不读取文件系统，也不改变 settings；
 *  - 唯一模式使用运行时的 settings 计算；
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

/** CLI 仅提供放开模式，硬拒绝规则仍由 PolicyEngine 执行。 */
export const POLICY_EXPLAIN_MODE_ORDER: readonly PermissionMode[] = ['yolo'];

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
 * 代表用例覆盖四种风险级，供当前放开模式的策略说明使用。
 *
 * `privileged_operation` 目前没有注册的内置工具，保留该行是为了展示
 * privileged 风险级在各模式下的判定，避免矩阵缺一档。
 */
function buildPolicyCases(): PolicyCaseDefinition[] {
  const cases: PolicyCaseDefinition[] = [
    { id: 'read', label: '只读', tool: 'read_file', riskLevel: 'read' },
    { id: 'write_code', label: '代码文件写入', tool: 'edit_file', riskLevel: 'write' },
    { id: 'write_other', label: '其他写入', tool: 'apply_workspace_edit', riskLevel: 'write' },
  ];

  cases.push({ id: 'execute', label: '执行命令', tool: 'run_command', riskLevel: 'execute' });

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
  /** 当前 CLI 模式 × 代表用例。 */
  modes: ExplainedPolicyMode[];
  overrides: {
    /** 工具级硬拒绝；优先于模式放行 */
    toolPolicies: Record<string, 'deny'>;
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
  const cases = buildPolicyCases();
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
    modes,
    overrides: {
      toolPolicies: { ...(settings.toolPolicies ?? {}) },
      protectedPaths: [...settings.protectedPaths],
      deniedPrograms: [...settings.deniedPrograms],
      deniedArgPatterns: [...settings.deniedArgPatterns],
    },
    notes: buildNotes(settings),
  };
}

/** 生成稳定的说明文本；不重复矩阵里已有的逐格 reason */
function buildNotes(settings: PolicySettings): string[] {
  const notes = [
    'yolo 模式不逐项审批。',
    '工具策略中的 deny 仍强制拒绝；旧 ask 覆盖不会在 yolo 下重新开启逐项审批。',
    'run_command 仍要求 OS 沙箱可用；沙箱缺失或探测失败时执行会被拒绝。',
    '受保护路径在写入与执行时无条件拒绝：' + settings.protectedPaths.join('、') + '。',
    `硬拒绝程序与配置黑名单共 ${settings.deniedPrograms.length} 项；命中即拒绝。`,
  ];
  if (Object.values(settings.toolPolicies ?? {}).includes('deny')) {
    notes.push('工具级 deny 策略优先于放开模式，不能由权限模式覆盖。');
  }
  return notes;
}
