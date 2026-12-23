/**
 * 增强版 ApprovalManager（v0.4.0 Phase 3）。
 *
 * 职责：
 *   - 四级风险审批（L0 自动放行 / L1 可选 / L2 必须 / L3 人工）；
 *   - 参数哈希绑定，参数变化后重新审批；
 *   - 审批记录持久化（ApprovalStore）；
 *   - 撤销、过期检查；
 *   - 子代理操作强制审批；
 *   - 全字段审计。
 *
 * 安全约束：
 *   - 权限由可信配置决定，模型不可自行决定；
 *   - L3 操作必须人工审批，非交互环境默认拒绝；
 *   - 不允许通过命令拆分绕过审批；
 *   - 默认不允许自动执行生产变更。
 */
import { ForgeError } from '@forgex/shared';
import type { AuditLogger } from '@forgex/security';
import type {
  ApprovalRecord,
  ApprovalRequest,
  ApprovalRiskLevel,
  ApprovalScope,
} from './types.js';
import {
  newApprovalId,
  approvalNowIso,
  expiryIso,
} from './types.js';
import { ApprovalPolicy, type ApprovalPolicyConfig } from './policy/approval-policy.js';
import { hashParams } from './requests/param-hasher.js';
import { ApprovalStore } from './store/approval-store.js';
import { ApprovalAudit } from './audit/approval-audit.js';

/** 人工审批处理器 */
export type HumanApprovalHandler = (
  request: ApprovalRequest,
) => Promise<{ approved: boolean; approver: string; reason?: string }>;

export interface ApprovalWaitOptions {
  signal?: AbortSignal;
  /** Maximum time to wait for a human decision, default 120 seconds. */
  timeoutMs?: number;
}

type HumanDecision = Awaited<ReturnType<HumanApprovalHandler>>;
type ApprovalInterruption = 'timeout' | 'cancelled';
type WaitDecision = HumanDecision & { interruption?: ApprovalInterruption };
export interface ApprovalResult {
  approved: boolean;
  record: ApprovalRecord;
  interruption?: ApprovalInterruption;
}

export interface ApprovalManagerOptions {
  /** 审批存储 */
  store: ApprovalStore;
  /** 审计日志 */
  auditLogger: AuditLogger;
  /** 策略配置 */
  policyConfig?: ApprovalPolicyConfig;
  /** 人工审批处理器（不传则非交互模式，L3 默认拒绝） */
  approvalHandler?: HumanApprovalHandler;
  /** 默认审批有效期（毫秒），默认 1 小时 */
  defaultTtlMs?: number;
  /** 申请主体 ID */
  applicant?: string;
}

export interface RequestApprovalParams {
  operation: string;
  riskLevel: ApprovalRiskLevel;
  summary: string;
  params: Record<string, unknown>;
  targetEnvironment: string;
  ttlMs?: number;
}

export class ApprovalManager {
  private readonly store: ApprovalStore;
  private readonly audit: ApprovalAudit;
  private readonly policy: ApprovalPolicy;
  private readonly handler: HumanApprovalHandler | undefined;
  private readonly defaultTtlMs: number;
  private readonly applicant: string;

  constructor(options: ApprovalManagerOptions) {
    this.store = options.store;
    this.audit = new ApprovalAudit(options.auditLogger);
    this.policy = new ApprovalPolicy(options.policyConfig);
    this.handler = options.approvalHandler;
    this.defaultTtlMs = options.defaultTtlMs ?? 60 * 60 * 1000;
    this.applicant = options.applicant ?? 'forgex-agent';
  }

  get interactive(): boolean {
    return typeof this.handler === 'function';
  }

  /**
   * 请求审批。
   *
   * 流程：
   *   1. 计算参数哈希；
   *   2. 检查是否已有有效审批（相同 scope hash）；
   *   3. L0 自动放行；
   *   4. L3 必须人工审批，非交互模式拒绝；
   *   5. L1/L2 根据策略决定。
   *
   * @returns 审批结果（approved/denied）和审批记录
   */
  async requestApproval(params: RequestApprovalParams, options: ApprovalWaitOptions = {}): Promise<ApprovalResult> {
    const paramHash = hashParams(params.operation, params.params);
    const scope: ApprovalScope = {
      operation: params.operation,
      paramHash,
      targetEnvironment: params.targetEnvironment,
      expiresAt: expiryIso(params.ttlMs ?? this.defaultTtlMs),
    };

    // Cached approvals cannot override the current policy or cross scope boundaries.
    const productionDenied = this.policy.isProductionDefaultDeny(params.riskLevel);
    const requiresDecision = !this.policy.isAutoAllowed(params.riskLevel)
      && this.policy.getRequirement(params.riskLevel) !== 'optional';
    if (!options.signal?.aborted && !productionDenied) {
      const existing = this.store.listByScope(paramHash).find(
        (r) => r.status === 'approved'
          && r.scope.expiresAt > approvalNowIso()
          && r.scope.operation === params.operation
          && r.scope.targetEnvironment === params.targetEnvironment
          && r.riskLevel === params.riskLevel
          && r.applicant === this.applicant
          && (!requiresDecision || !['', 'auto', 'auto-optional', 'system'].includes(r.approver)),
      );
      if (existing) {
        return { approved: true, record: existing };
      }
    }

    // 创建审批记录
    const record: ApprovalRecord = {
      id: newApprovalId(),
      operation: params.operation,
      riskLevel: params.riskLevel,
      summary: params.summary,
      scope,
      applicant: this.applicant,
      approver: '',
      status: 'pending',
      createdAt: approvalNowIso(),
    };
    this.store.create(record);
    await this.audit.recordRequest(record);

    if (options.signal?.aborted) {
      return this.finish(record, { approved: false, approver: 'system', reason: '审批已取消', interruption: 'cancelled' });
    }
    if (productionDenied) {
      return this.finish(record, { approved: false, approver: 'system', reason: '生产环境 L3 操作默认拒绝' });
    }
    if (this.policy.isAutoAllowed(params.riskLevel)) {
      return this.finish(record, { approved: true, approver: 'auto' });
    }
    if (this.policy.getRequirement(params.riskLevel) === 'optional') {
      return this.finish(record, { approved: true, approver: 'auto-optional' });
    }
    if (!this.handler) {
      return this.finish(record, { approved: false, approver: 'system', reason: '非交互模式，操作默认拒绝' });
    }

    const request: ApprovalRequest = {
      id: record.id,
      operation: record.operation,
      riskLevel: record.riskLevel,
      summary: record.summary,
      params: params.params,
      scope: record.scope,
      applicant: record.applicant,
      createdAt: record.createdAt,
    };
    const decision = await this.waitForHuman(this.handler, request, options);
    // A late handler result must never become a reusable approval.
    if (options.signal?.aborted) {
      return this.finish(record, { approved: false, approver: 'system', reason: '审批已取消', interruption: 'cancelled' });
    }
    if (decision.approved && record.scope.expiresAt <= approvalNowIso()) {
      return this.finish(record, { approved: false, approver: 'system', reason: '审批已过期' });
    }
    return this.finish(record, decision);
  }

  private waitForHuman(
    handler: HumanApprovalHandler,
    request: ApprovalRequest,
    options: ApprovalWaitOptions,
  ): Promise<WaitDecision> {
    const requestedTimeout = options.timeoutMs ?? 120_000;
    const timeoutMs = Number.isFinite(requestedTimeout)
      ? Math.min(2_147_483_647, Math.max(1, requestedTimeout))
      : 120_000;
    const signal = options.signal;
    return new Promise<WaitDecision>((resolve) => {
      let settled = false;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const finish = (decision: WaitDecision) => {
        if (settled) return;
        settled = true;
        if (timer !== undefined) clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        resolve(decision);
      };
      const onAbort = () => finish({
        approved: false, approver: 'system', reason: '审批已取消', interruption: 'cancelled',
      });
      if (signal?.aborted) {
        onAbort();
        return;
      }
      signal?.addEventListener('abort', onAbort, { once: true });
      timer = setTimeout(() => finish({
        approved: false, approver: 'system', reason: '审批超时', interruption: 'timeout',
      }), timeoutMs);
      void Promise.resolve().then(() => handler(request)).then(
        (decision) => finish(decision),
        () => finish({ approved: false, approver: 'system', reason: '审批回调异常' }),
      );
    });
  }

  private async finish(record: ApprovalRecord, decision: WaitDecision): Promise<ApprovalResult> {
    const status = decision.approved ? 'approved' : 'denied';
    const reason = decision.approved ? undefined : (decision.reason ?? '用户拒绝');
    this.store.updateStatus(record.id, status, decision.approver, reason);
    record.status = status;
    record.approver = decision.approver;
    record.decidedAt = approvalNowIso();
    if (reason !== undefined) record.denialReason = reason;
    await this.audit.recordDecision(record, status, decision.approver);
    return {
      approved: decision.approved,
      record,
      ...(decision.interruption ? { interruption: decision.interruption } : {}),
    };
  }

  /** 撤销审批 */
  revoke(approvalId: string): void {
    const record = this.store.get(approvalId);
    if (!record) {
      throw new ForgeError('APPROVAL_REVOKED', `审批记录不存在: ${approvalId}`);
    }
    if (record.status === 'approved') {
      this.store.updateStatus(approvalId, 'revoked');
    }
  }

  /** 检查审批是否过期 */
  isExpired(approvalId: string): boolean {
    const record = this.store.get(approvalId);
    if (!record) return true;
    return record.scope.expiresAt < approvalNowIso();
  }

  /** 清理过期审批 */
  expireOutdated(): number {
    return this.store.expireOutdated();
  }

  /** Hash-only lookup for diagnostics; requestApproval performs authoritative scoped checks. */
  hasValidApproval(operation: string, params: Record<string, unknown>): boolean {
    const paramHash = hashParams(operation, params);
    return this.store.hasValidApproval(paramHash);
  }
}
