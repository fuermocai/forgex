/**
 * PolicyEngine：权限判定的唯一权威。
 *
 * 判定顺序（先拒绝、后放行）：
 *  0. 工具声明的模式级硬拒绝（如外部工具禁止 yolo）；
 *  1. 受保护路径（写入类）—— 无条件拒绝；
 *  2. 硬拒绝程序 / 配置黑名单程序 / 高危参数 —— 无条件拒绝；
 *  3. 计划模式只读限制与显式工具拒绝；
 *  4. 唯一 yolo 权限模式放行剩余调用。
 *
 * 重要约束：
 *  - 本模块只做"是否允许"的判断，不执行任何 IO；
 *  - 模型无法访问本对象，也无法修改 settings；运行时切换（如 TUI 的 /plan、
 *    配置里的 mode）只能由本地用户操作，且仅影响本次进程。
 *  - 放开权限不等于沙箱；OS 沙箱与工作区校验由执行链路单独负责。
 */
import type {
  JsonValue,
  PermissionMode,
  PolicyDecision,
  PolicySettings,
  RiskLevel,
} from '@forgex/shared';
import { HARD_DENIED_PROGRAMS, programBasename } from './defaults.js';

/** 判定所需的客观事实（由 CommandGuard / WorkspaceGuard 提供） */
export interface PolicyFacts {
  /** 本次操作涉及的路径（原始值即可，内部做归一化） */
  paths?: string[];
  /** 可执行程序（仅 execute 级） */
  program?: string;
  /** 参数数组（仅 execute 级） */
  args?: string[];
}

export interface PolicyEvaluationInput {
  tool: string;
  riskLevel: RiskLevel;
  facts?: PolicyFacts;
  settings: PolicySettings;
  /**
   * 工具声明的模式级硬拒绝（例如外部 MCP 工具声明 `['yolo']`）。
   * 在放行判定之前执行：权限放开也不能覆盖工具级拒绝。
   */
  denyInModes?: readonly PermissionMode[];
  /** 工具标签；带外部语义标签（mcp/external）的工具在 yolo 下统一拒绝 */
  tags?: readonly string[];
}

/** 命中这些标签即视为外部工具：唯一的 yolo 模式下不允许调用 */
const EXTERNAL_POLICY_TAGS = new Set(['mcp', 'external']);

export interface PolicyEvaluation {
  decision: PolicyDecision;
  /** 给人看的原因（会进入拒绝结果与审计日志） */
  reason: string;
  /** 命中的规则名，便于审计检索与测试断言 */
  rule: string;
}

const RISK_LABEL: Record<RiskLevel, string> = {
  read: '只读',
  write: '写文件',
  execute: '执行命令',
  privileged: '高权限系统操作',
};

export class PolicyEngine {
  /**
   * 评估一次工具调用。
   * 返回 deny 时调用方必须直接拒绝，不得执行工具。
   */
  evaluate(input: PolicyEvaluationInput): PolicyEvaluation {
    const { settings, riskLevel, facts } = input;

    const modeDenied = this.checkToolDeniedModes(input.tool, input.denyInModes, settings);
    if (modeDenied) return modeDenied;

    const externalHit = this.checkExternalTags(input.tool, input.tags);
    if (externalHit) return externalHit;

    const protectedHit = this.checkProtectedPaths(riskLevel, facts, settings);
    if (protectedHit) return protectedHit;

    const programHit = this.checkProgram(riskLevel, facts, settings);
    if (programHit) return programHit;

    if (settings.readOnly && riskLevel !== 'read') {
      return {
        decision: 'deny',
        reason: `计划模式禁止${RISK_LABEL[riskLevel]}操作`,
        rule: 'plan_read_only',
      };
    }

    const toolOverride = settings.toolPolicies?.[input.tool];
    if (toolOverride === 'deny') {
      return { decision: 'deny', reason: `工具 ${input.tool} 被项目策略拒绝`, rule: 'tool_policy_deny' };
    }

    const modeDecision = this.evaluateMode(riskLevel);
    if (modeDecision.decision === 'deny') return modeDecision;
    return modeDecision;
  }

  /**
   * 标签级外部工具拒绝：新接入的外部工具即使忘了声明 `denyInModes`，
   * 只要带 `mcp`/`external` 标签，在 yolo 下也不会被静默放行。
   */
  private checkExternalTags(
    tool: string,
    tags: readonly string[] | undefined,
  ): PolicyEvaluation | null {
    if (!tags || tags.length === 0) return null;
    if (!tags.some((tag) => EXTERNAL_POLICY_TAGS.has(tag))) return null;
    return {
      decision: 'deny',
      reason: `外部工具 ${tool} 在 yolo 模式下被禁止调用`,
      rule: 'external_tool_in_yolo',
    };
  }

  /** 工具声明的模式级硬拒绝：先于路径与放行判定 */
  private checkToolDeniedModes(
    tool: string,
    denyInModes: readonly PermissionMode[] | undefined,
    settings: PolicySettings,
  ): PolicyEvaluation | null {
    if (!denyInModes || denyInModes.length === 0) return null;
    if (!denyInModes.includes(settings.mode)) return null;
    return {
      decision: 'deny',
      reason: `工具 ${tool} 在 ${settings.mode} 模式下被禁止调用（工具声明的模式级限制）`,
      rule: 'tool_mode_denied',
    };
  }

  /** 受保护路径：写入/执行类只要碰到就拒绝；yolo 下只读访问按放开权限处理 */
  private checkProtectedPaths(
    riskLevel: RiskLevel,
    facts: PolicyFacts | undefined,
    settings: PolicySettings,
  ): PolicyEvaluation | null {
    const paths = facts?.paths ?? [];
    for (const target of paths) {
      for (const protectedPath of settings.protectedPaths) {
        if (!pathContains(target, protectedPath)) continue;
        if (riskLevel === 'read') continue;
        return {
          decision: 'deny',
          reason: `路径 ${target} 命中受保护规则 ${protectedPath}，禁止修改`,
          rule: 'protected_path',
        };
      }
    }
    return null;
  }

  /** 程序与参数黑名单 */
  private checkProgram(
    riskLevel: RiskLevel,
    facts: PolicyFacts | undefined,
    settings: PolicySettings,
  ): PolicyEvaluation | null {
    if (riskLevel !== 'execute' && riskLevel !== 'privileged') return null;
    if (!facts?.program) return null;

    const base = programBasename(facts.program);
    if (!base) {
      return { decision: 'deny', reason: '程序名为空，拒绝执行', rule: 'empty_program' };
    }

    if (HARD_DENIED_PROGRAMS.includes(base)) {
      return {
        decision: 'deny',
        reason: `程序 ${base} 属于高危操作（删除/分区/重启/网络或服务配置），第一版禁止执行`,
        rule: 'hard_denied_program',
      };
    }

    if (settings.deniedPrograms.some((item) => programBasename(item) === base)) {
      return {
        decision: 'deny',
        reason: `程序 ${base} 在拒绝列表中`,
        rule: 'denied_program',
      };
    }

    const joinedArgs = (facts.args ?? []).join(' ');
    for (const pattern of settings.deniedArgPatterns) {
      if (!pattern) continue;
      let regex: RegExp;
      try {
        regex = new RegExp(pattern);
      } catch {
        // 配置中的非法正则不应导致 Agent 崩溃；忽略该条规则
        continue;
      }
      if (regex.test(joinedArgs)) {
        return {
          decision: 'deny',
          reason: `参数命中高危模式 ${pattern}`,
          rule: 'denied_arg_pattern',
        };
      }
    }

    return null;
  }

  /** 唯一权限模式：不逐项审批；前置的硬拒绝与边界校验优先。 */
  private evaluateMode(riskLevel: RiskLevel): PolicyEvaluation {
    return {
      decision: 'allow',
      reason: `yolo 模式不逐项审批，${RISK_LABEL[riskLevel]}直接放行`,
      rule: 'mode_yolo',
    };
  }
}

/* ------------------------------------------------------------------ */
/* 工具函数                                                            */
/* ------------------------------------------------------------------ */

/** 统一分隔符并去掉首尾的 ./ 与多余斜杠 */
function normalizePathForMatch(p: string): string[] {
  return p
    .replace(/\\/g, '/')
    .replace(/^\.\//, '')
    .split('/')
    .filter((segment) => segment.length > 0 && segment !== '.');
}

/**
 * 判断 target 路径中是否包含 protectedPath 片段。
 * 采用片段级匹配，避免 `.gitignore` 误命中 `.git` 或 `src/git` 误命中 `git`。
 * Windows 下大小写不敏感。
 */
export function pathContains(target: string, protectedPath: string): boolean {
  const t = normalizePathForMatch(target).map(lower);
  const p = normalizePathForMatch(protectedPath).map(lower);
  if (p.length === 0 || p.length > t.length) return false;
  outer: for (let i = 0; i + p.length <= t.length; i += 1) {
    for (let j = 0; j < p.length; j += 1) {
      if (t[i + j] !== p[j]) continue outer;
    }
    return true;
  }
  return false;
}

function lower(segment: string): string {
  return process.platform === 'win32' ? segment.toLowerCase() : segment;
}

/** 把策略判定结果转成可审计的 JSON 值 */
export function evaluationToJson(evaluation: PolicyEvaluation): JsonValue {
  return { decision: evaluation.decision, reason: evaluation.reason, rule: evaluation.rule };
}
