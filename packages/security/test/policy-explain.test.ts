import { describe, expect, it } from 'vitest';
import {
  POLICY_EXPLAIN_MODE_ORDER,
  POLICY_EXPLAIN_SCHEMA_VERSION,
  createDefaultPolicySettings,
  explainPolicy,
  type PolicyCaseId,
  type PolicyExplanation,
} from '../src/index.js';

function settingsWith(overrides: Partial<Parameters<typeof createDefaultPolicySettings>[0]> = {}) {
  return createDefaultPolicySettings({ workspaceRoots: [process.cwd()], ...overrides });
}

function decisionOf(explanation: PolicyExplanation, caseId: PolicyCaseId): string {
  const caseEntry = explanation.modes[0]?.cases.find((entry) => entry.case === caseId);
  if (!caseEntry) throw new Error(`missing yolo/${caseId}`);
  return caseEntry.decision;
}

describe('explainPolicy for the single permission mode', () => {
  it('shows one yolo column and allows all risk levels absent a hard denial', () => {
    const explanation = explainPolicy(settingsWith());
    expect(explanation.schemaVersion).toBe(POLICY_EXPLAIN_SCHEMA_VERSION);
    expect(explanation.mode).toBe('yolo');
    expect(explanation.modes.map((entry) => entry.mode)).toEqual([...POLICY_EXPLAIN_MODE_ORDER]);
    expect(POLICY_EXPLAIN_MODE_ORDER).toEqual(['yolo']);
    for (const caseId of ['read', 'write_code', 'write_other', 'execute', 'privileged'] as const) {
      expect(decisionOf(explanation, caseId)).toBe('allow');
    }
  });

  it('explains that hard checks and sandbox requirements remain active', () => {
    const explanation = explainPolicy(settingsWith({
      protectedPaths: ['.git', '.env'],
      deniedPrograms: ['wipe-disk'],
    }));
    expect(explanation.notes.some((note) => note.includes('不逐项审批'))).toBe(true);
    expect(explanation.notes.some((note) => note.includes('OS 沙箱'))).toBe(true);
    expect(explanation.notes.some((note) => note.includes('.git、.env'))).toBe(true);
    expect(explanation.notes.some((note) => note.includes('硬拒绝程序'))).toBe(true);
  });

  it('keeps explicit tool denials above the open mode', () => {
    const explanation = explainPolicy(settingsWith({ toolPolicies: { edit_file: 'deny' } }));
    expect(decisionOf(explanation, 'write_code')).toBe('deny');
    expect(explanation.overrides.toolPolicies).toEqual({ edit_file: 'deny' });
    expect(explanation.notes.some((note) => note.includes('工具级 deny'))).toBe(true);
  });

  it('keeps plan mode as a separate read-only restriction', () => {
    const settings = settingsWith();
    settings.readOnly = true;
    const explanation = explainPolicy(settings);
    expect(decisionOf(explanation, 'read')).toBe('allow');
    expect(decisionOf(explanation, 'write_code')).toBe('deny');
    expect(decisionOf(explanation, 'execute')).toBe('deny');
  });

  it('serializes with complete decision evidence', () => {
    const explanation = explainPolicy(settingsWith());
    const roundTrip = JSON.parse(JSON.stringify(explanation)) as PolicyExplanation;
    expect(roundTrip).toEqual(explanation);
    const cell = roundTrip.modes[0]?.cases[1];
    expect(cell?.reason.length).toBeGreaterThan(0);
    expect(cell?.rule.length).toBeGreaterThan(0);
  });
});
