/**
 * `forgex policy explain` 的数据源测试。
 *
 * 重点不是重复 PolicyEngine 的矩阵测试，而是确认解释输出：
 *  - 覆盖四种模式与五个代表用例；
 *  - 与默认策略的实际判定一致（standard 的代码写入放行、其他写入/命令审批）；
 *  - 把 requireApprovalFor* / toolPolicies / allowedPrograms 的影响写进 notes。
 */
import { describe, expect, it } from 'vitest';
import {
  POLICY_EXPLAIN_MODE_ORDER,
  POLICY_EXPLAIN_SCHEMA_VERSION,
  createDefaultPolicySettings,
  explainPolicy,
  type PolicyCaseId,
  type PolicyExplanation,
} from '../src/index.js';

function settingsWith(overrides: Partial<Parameters<typeof createDefaultPolicySettings>[0]> = {}): ReturnType<typeof createDefaultPolicySettings> {
  return createDefaultPolicySettings({ workspaceRoots: [process.cwd()], ...overrides });
}

function decisionOf(explanation: PolicyExplanation, mode: string, caseId: PolicyCaseId): string {
  const modeEntry = explanation.modes.find((entry) => entry.mode === mode);
  const caseEntry = modeEntry?.cases.find((entry) => entry.case === caseId);
  if (!caseEntry) throw new Error(`missing ${mode}/${caseId}`);
  return caseEntry.decision;
}

describe('explainPolicy 生效矩阵', () => {
  it('standard 默认：代码写入放行，其他写入与命令审批，高权限拒绝', () => {
    const explanation = explainPolicy(settingsWith({ mode: 'standard' }));
    expect(explanation.schemaVersion).toBe(POLICY_EXPLAIN_SCHEMA_VERSION);
    expect(explanation.mode).toBe('standard');
    expect(decisionOf(explanation, 'standard', 'read')).toBe('allow');
    expect(decisionOf(explanation, 'standard', 'write_code')).toBe('allow');
    expect(decisionOf(explanation, 'standard', 'write_other')).toBe('ask');
    expect(decisionOf(explanation, 'standard', 'execute')).toBe('ask');
    expect(decisionOf(explanation, 'standard', 'privileged')).toBe('deny');
  });

  it('readonly 只放行只读，其余全部拒绝', () => {
    const explanation = explainPolicy(settingsWith({ mode: 'readonly' }));
    expect(decisionOf(explanation, 'readonly', 'read')).toBe('allow');
    for (const caseId of ['write_code', 'write_other', 'execute', 'privileged'] as const) {
      expect(decisionOf(explanation, 'readonly', caseId)).toBe('deny');
    }
  });

  it('trusted 放行写入，命令与高权限仍需审批', () => {
    const explanation = explainPolicy(settingsWith({ mode: 'trusted' }));
    expect(decisionOf(explanation, 'trusted', 'write_code')).toBe('allow');
    expect(decisionOf(explanation, 'trusted', 'write_other')).toBe('allow');
    expect(decisionOf(explanation, 'trusted', 'execute')).toBe('ask');
    expect(decisionOf(explanation, 'trusted', 'privileged')).toBe('ask');
  });

  it('yolo 关闭审批，但不改变矩阵里对硬规则的说明', () => {
    const explanation = explainPolicy(settingsWith({ mode: 'yolo' }));
    expect(decisionOf(explanation, 'yolo', 'execute')).toBe('allow');
    expect(decisionOf(explanation, 'yolo', 'privileged')).toBe('allow');
    expect(explanation.notes.some((note) => note.includes('allow 只表示'))).toBe(true);
  });

  it('四种模式都按固定顺序输出，每个模式都有完整用例', () => {
    const explanation = explainPolicy(settingsWith());
    expect(explanation.modes.map((entry) => entry.mode)).toEqual([...POLICY_EXPLAIN_MODE_ORDER]);
    for (const entry of explanation.modes) {
      expect(entry.cases.map((item) => item.case)).toEqual([
        'read',
        'write_code',
        'write_other',
        'execute',
        'privileged',
      ]);
    }
  });
});

describe('explainPolicy 覆盖项', () => {
  it('requireApprovalForWrite=true 时 standard 的代码写入改为审批', () => {
    const explanation = explainPolicy(settingsWith({ mode: 'standard', requireApprovalForWrite: true }));
    expect(decisionOf(explanation, 'standard', 'write_code')).toBe('ask');
    expect(explanation.notes.some((note) => note.includes('requireApprovalForWrite=true'))).toBe(true);
    expect(explanation.notes.some((note) => note.includes('edit_file_hashline'))).toBe(true);
  });

  it('requireApprovalForExecute=false 时 standard 的命令执行放行', () => {
    const explanation = explainPolicy(settingsWith({ mode: 'standard', requireApprovalForExecute: false }));
    expect(decisionOf(explanation, 'standard', 'execute')).toBe('allow');
    expect(explanation.notes.some((note) => note.includes('requireApprovalForExecute=false'))).toBe(true);
    expect(explanation.notes.some((note) => note.includes('白名单外的程序仍为 ask'))).toBe(true);
  });

  it('toolPolicies 的 ask 会覆盖 standard 的默认放行', () => {
    const explanation = explainPolicy(settingsWith({ mode: 'standard', toolPolicies: { edit_file: 'ask' } }));
    expect(decisionOf(explanation, 'standard', 'write_code')).toBe('ask');
    expect(explanation.overrides.toolPolicies).toEqual({ edit_file: 'ask' });
    expect(explanation.notes.some((note) => note.includes('edit_file=ask'))).toBe(true);
  });

  it('关闭命令审批后，allowedPrograms 拆成白名单内/外两行并保持降级语义', () => {
    const explanation = explainPolicy(settingsWith({
      mode: 'trusted',
      allowedPrograms: ['node', 'pnpm'],
      requireApprovalForExecute: false,
    }));
    expect(explanation.overrides.allowedPrograms).toEqual(['node', 'pnpm']);
    expect(explanation.notes.some((note) => note.includes('白名单外的程序'))).toBe(true);

    const ids = explanation.modes[0]!.cases.map((item) => item.case);
    expect(ids).toEqual(['read', 'write_code', 'write_other', 'execute', 'execute_unlisted', 'privileged']);

    expect(decisionOf(explanation, 'trusted', 'execute')).toBe('allow');
    expect(decisionOf(explanation, 'trusted', 'execute_unlisted')).toBe('ask');
    expect(decisionOf(explanation, 'standard', 'execute')).toBe('allow');
    expect(decisionOf(explanation, 'standard', 'execute_unlisted')).toBe('ask');
    expect(decisionOf(explanation, 'yolo', 'execute')).toBe('allow');
    expect(decisionOf(explanation, 'yolo', 'execute_unlisted')).toBe('allow');
  });

  it('命令审批开启时白名单不改变判定，矩阵保持单行', () => {
    const explanation = explainPolicy(settingsWith({ mode: 'trusted', allowedPrograms: ['node'] }));
    const ids = explanation.modes[0]!.cases.map((item) => item.case);
    expect(ids).not.toContain('execute_unlisted');
    expect(explanation.notes.some((note) => note.includes('白名单不改变判定'))).toBe(true);
  });

  it('输出可 JSON 序列化，且保留每格 reason/rule', () => {
    const explanation = explainPolicy(settingsWith({ mode: 'standard' }));
    const roundTrip = JSON.parse(JSON.stringify(explanation)) as PolicyExplanation;
    expect(roundTrip).toEqual(explanation);
    const cell = roundTrip.modes[0]?.cases[1];
    expect(cell?.reason.length).toBeGreaterThan(0);
    expect(cell?.rule.length).toBeGreaterThan(0);
  });
});
