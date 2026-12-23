import { describe, expect, it, vi } from 'vitest';
import { JsonlEventStore, type ApprovalRequest as LegacyRequest } from '@forgex/shared';
import { AuditLogger, MemoryAuditSink } from '@forgex/security';
import { ApprovalManager, type ApprovalManagerOptions, type RequestApprovalParams } from '../src/approval-manager.js';
import { LegacyApprovalManager } from '../src/compat/legacy-approval-manager.js';
import { ApprovalStore } from '../src/store/approval-store.js';
import { hashParams } from '../src/requests/param-hasher.js';

const request: RequestApprovalParams = {
  operation: 'edit_file',
  riskLevel: 'L2',
  summary: 'Edit a source file',
  params: { path: 'a.ts' },
  targetEnvironment: 'local',
};
const legacyRequest: LegacyRequest = {
  id: 'legacy-1', tool: 'run_command', riskLevel: 'execute',
  reason: 'Run a check', input: { program: 'test' },
};

function fixture() {
  const store = new ApprovalStore(new JsonlEventStore(':memory:'));
  const auditLogger = new AuditLogger({ sinks: [new MemoryAuditSink()] });
  const create = (options: Partial<ApprovalManagerOptions> = {}) =>
    new ApprovalManager({ store, auditLogger, ...options });
  return { store, create };
}

function pendingDecision() {
  let approve!: (value: { approved: boolean; approver: string }) => void;
  let entered!: () => void;
  const started = new Promise<void>(resolve => { entered = resolve; });
  const response = new Promise<{ approved: boolean; approver: string }>(resolve => { approve = resolve; });
  const handler = vi.fn(() => { entered(); return response; });
  return { handler, started, approve: () => approve({ approved: true, approver: 'reviewer' }) };
}

describe('Approval lifecycle', () => {
  it('reports actual interactive capability through the legacy wrapper', () => {
    const { create } = fixture();
    expect(new LegacyApprovalManager({ approvalManager: create() }).interactive).toBe(false);
    expect(new LegacyApprovalManager({
      approvalManager: create({ approvalHandler: async () => ({ approved: true, approver: 'reviewer' }) }),
    }).interactive).toBe(true);
  });

  it('returns timeout for a pending legacy handler and never persists late approval', async () => {
    const { store, create } = fixture();
    const pending = pendingDecision();
    const legacy = new LegacyApprovalManager({
      approvalManager: create({ approvalHandler: pending.handler }), timeoutMs: 20,
    });
    const result = legacy.request(legacyRequest);
    await pending.started;
    await expect(result).resolves.toBe('timeout');
    const hash = hashParams(legacyRequest.tool, { input: legacyRequest.input, preview: legacyRequest.preview });
    const record = store.listByScope(hash)[0];
    expect(record?.status).toBe('denied');
    expect(record?.denialReason).toBe('审批超时');
    pending.approve();
    await Promise.resolve();
    expect(store.get(record!.id)?.status).toBe('denied');
    expect(store.hasValidApproval(hash)).toBe(false);
  });

  it('cancels a pending decision and ignores late approval', async () => {
    const { store, create } = fixture();
    const pending = pendingDecision();
    const controller = new AbortController();
    const manager = create({ approvalHandler: pending.handler });
    const result = manager.requestApproval(request, { signal: controller.signal });
    await pending.started;
    controller.abort();
    const denied = await result;
    expect(denied).toMatchObject({ approved: false, interruption: 'cancelled', record: { status: 'denied' } });
    pending.approve();
    await Promise.resolve();
    expect(store.get(denied.record.id)?.status).toBe('denied');
  });

  it('denies an already cancelled request without invoking the handler', async () => {
    const { create } = fixture();
    const handler = vi.fn(async () => ({ approved: true, approver: 'reviewer' }));
    const controller = new AbortController();
    controller.abort();
    const result = await create({ approvalHandler: handler }).requestApproval(request, { signal: controller.signal });
    expect(result).toMatchObject({ approved: false, interruption: 'cancelled' });
    expect(handler).not.toHaveBeenCalled();
  });

  it('persists denial when the handler rejects', async () => {
    const { store, create } = fixture();
    const manager = create({ approvalHandler: async () => { throw new Error('handler failed'); } });
    const result = await manager.requestApproval(request);
    expect(result.approved).toBe(false);
    expect(store.get(result.record.id)?.status).toBe('denied');
  });

  it('does not reuse approval across environments, applicants or risk levels', async () => {
    const { create } = fixture();
    const handler = vi.fn(async () => ({ approved: true, approver: 'reviewer' }));
    const manager = create({ applicant: 'one', approvalHandler: handler });
    const first = await manager.requestApproval(request);
    expect((await manager.requestApproval(request)).record.id).toBe(first.record.id);
    const otherEnvironment = await manager.requestApproval({ ...request, targetEnvironment: 'staging' });
    const otherRisk = await manager.requestApproval({ ...request, riskLevel: 'L3' });
    const otherApplicant = await create({ applicant: 'two', approvalHandler: handler }).requestApproval(request);
    expect(new Set([first.record.id, otherEnvironment.record.id, otherRisk.record.id, otherApplicant.record.id]).size).toBe(4);
    expect(handler).toHaveBeenCalledTimes(4);
  });

  it('enforces production policy even when a matching previous approval exists', async () => {
    const { create } = fixture();
    const handler = vi.fn(async () => ({ approved: true, approver: 'reviewer' }));
    const highRisk: RequestApprovalParams = { ...request, riskLevel: 'L3', targetEnvironment: 'production' };
    expect((await create({ approvalHandler: handler }).requestApproval(highRisk)).approved).toBe(true);
    const result = await create({ approvalHandler: handler, policyConfig: { isProduction: true } }).requestApproval(highRisk);
    expect(result.approved).toBe(false);
    expect(handler).toHaveBeenCalledTimes(1);
  });

  it('requires fresh human approval after policy changes from automatic to required', async () => {
    const { create } = fixture();
    const automatic = create({ policyConfig: { overrides: { L2: 'auto_allow' } } });
    expect((await automatic.requestApproval(request)).approved).toBe(true);
    const result = await create().requestApproval(request);
    expect(result.approved).toBe(false);
  });
});
