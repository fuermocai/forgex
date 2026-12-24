/**
 * forgex policy explain：打印当前生效的权限矩阵。
 *
 * 为什么需要这个命令：
 *  - 审批行为由"模式 × 风险级 × requireApprovalFor* × toolPolicies"共同决定，
 *    只读 README 很容易记成"所有写操作都会弹窗"；
 *  - 矩阵直接调用 PolicyEngine.evaluate() 计算，保证输出与运行时判定同源；
 *  - 支持 --json，便于部署脚本或桌面端复用同一份结果。
 */
import { stderr, stdout } from 'node:process';
import stringWidth from 'string-width';
import { createDefaultPolicySettings, explainPolicy, type PolicyExplanation } from '@forgex/security';
import { flagBool, flagString, type ParsedArgs } from '../args.js';
import { loadConfig } from '../config/load-config.js';

export interface PolicyExplanationMeta {
  configPath: string | null;
  sources: string[];
}

export type PolicyArgsValidation =
  | { ok: true; subcommand: 'explain' }
  | { ok: false; message: string };

/** `policy` 目前只有一个子命令；裸 `policy` 等价于 `policy explain` */
export function validatePolicyArgs(positionals: readonly string[]): PolicyArgsValidation {
  const subcommand = positionals[0];
  if (subcommand !== undefined && subcommand !== 'explain') {
    return {
      ok: false,
      message: `未知的 policy 子命令：${subcommand}\n用法：forgex policy explain [--json] [--config <path>] [--mode <模式>]`,
    };
  }
  if (positionals.length > 1) {
    return { ok: false, message: `policy explain 不接受额外参数：${positionals.slice(1).join(' ')}` };
  }
  return { ok: true, subcommand: 'explain' };
}

export function policyCommand(args: ParsedArgs, options: { cwd: string }): number {
  const validation = validatePolicyArgs(args.positionals);
  if (!validation.ok) {
    stderr.write(`${validation.message}\n`);
    return 2;
  }

  const configPath = flagString(args.flags, 'config');
  const mode = flagString(args.flags, 'mode');
  const loaded = loadConfig({
    cwd: options.cwd,
    ...(configPath ? { configPath } : {}),
    ...(mode ? { permissionMode: mode } : {}),
  });

  const security = loaded.config.security;
  const settings = createDefaultPolicySettings({
    workspaceRoots: security.workspaceRoots,
    writableRoots: security.writableRoots,
    mode: security.mode,
    toolPolicies: security.toolPolicies,
    allowedPrograms: security.allowedPrograms,
    commandTimeoutMs: security.commandTimeoutMs,
    requireApprovalForWrite: security.requireApprovalForWrite,
    requireApprovalForExecute: security.requireApprovalForExecute,
    auditLogPath: security.auditLogPath,
    remoteHosts: security.remoteHosts,
  });
  const explanation = explainPolicy(settings);
  const meta: PolicyExplanationMeta = { configPath: loaded.configPath, sources: loaded.sources };

  if (flagBool(args.flags, 'json')) {
    stdout.write(`${JSON.stringify({ ...explanation, ...meta }, null, 2)}\n`);
    return 0;
  }

  stdout.write(`${renderPolicyExplanation(explanation, meta)}\n`);
  return 0;
}

/**
 * 渲染人类可读的矩阵。
 *
 * 决策列固定为四档模式；第一列用 string-width 计算宽度，避免中文场景名
 * 把表格挤歪（`padEnd` 按码点计数，中文会少补空格）。
 */
export function renderPolicyExplanation(explanation: PolicyExplanation, meta: PolicyExplanationMeta): string {
  const lines: string[] = [];
  const modeNames = explanation.modes.map((entry) => entry.mode);

  lines.push(`ForgeX 生效权限策略（schema ${explanation.schemaVersion}）`);
  lines.push(`当前模式：${explanation.mode}`);
  lines.push(`写入审批：${explanation.approval.requireApprovalForWrite ? '需要（requireApprovalForWrite=true）' : '按工具（requireApprovalForWrite=false）'}`);
  lines.push(`命令审批：${explanation.approval.requireApprovalForExecute ? '需要（requireApprovalForExecute=true）' : '关闭（requireApprovalForExecute=false）'}`);
  lines.push(`配置来源：${meta.sources.join(' > ')}${meta.configPath ? `（${meta.configPath}）` : '（未找到配置文件，使用默认值）'}`);
  lines.push('');

  const firstMode = explanation.modes[0];
  if (!firstMode) return lines.join('\n');

  const scenarioWidth = Math.max(displayWidth('场景'), ...firstMode.cases.map((item) => displayWidth(item.label))) + 2;
  const toolWidth = Math.max(displayWidth('代表工具'), ...firstMode.cases.map((item) => displayWidth(item.tool))) + 2;
  const decisionWidth = Math.max(7, ...modeNames.map((mode) => displayWidth(mode))) + 2;

  lines.push(
    pad('场景', scenarioWidth)
      + pad('代表工具', toolWidth)
      + modeNames.map((mode) => pad(mode, decisionWidth)).join(''),
  );

  firstMode.cases.forEach((definition, index) => {
    const decisions = explanation.modes.map((entry) => entry.cases[index]?.decision ?? 'deny');
    lines.push(
      pad(definition.label, scenarioWidth)
        + pad(definition.tool, toolWidth)
        + decisions.map((decision) => pad(decision, decisionWidth)).join(''),
    );
  });

  lines.push('');
  lines.push('说明：');
  for (const note of explanation.notes) lines.push(`- ${note}`);
  return lines.join('\n');
}

function displayWidth(value: string): number {
  return stringWidth(value);
}

function pad(value: string, width: number): string {
  return value + ' '.repeat(Math.max(1, width - displayWidth(value)));
}
