/**
 * ContinuationManager：长任务检查点与恢复（v0.5.0 Phase 2）。
 *
 * 职责：
 *   - 宿主通过 saveCheckpoint 显式持久化工作流检查点；
 *   - 复用 RecoveryVerifier 的环境/策略校验；
 *   - 兼容旧 onStep/pause 接口；不负责停止执行器或自动续跑。
 * 生产 CLI 任务恢复请使用 @forgex/recovery 的 task-recovery。
 *
 * 复用：v0.4.0 CheckpointStore + RecoveryVerifier。
 */
import { randomUUID } from 'node:crypto';
import { ForgeError } from '@forgex/shared';
import {
  CheckpointStore,
  RecoveryVerifier,
  type EnvironmentSnapshot,
} from '@forgex/recovery';

export interface ContinuationManagerOptions {
  /** v0.4.0 检查点存储 */
  checkpointStore: CheckpointStore;
  /** v0.4.0 恢复验证器 */
  recoveryVerifier: RecoveryVerifier;
  /** @deprecated Retained for compatibility; hosts must save checkpoints explicitly. */
  checkpointInterval: number;
}

export interface ContinuationCheckpoint {
  /** 唯一 ID */
  runId: string;
  /** 需求 ID */
  requirementId: string;
  /** 当前执行到的步骤索引 */
  currentStepIndex: number;
  /** 已完成的步骤 ID 列表（幂等跳过） */
  completedStepIds: string[];
  /** 执行上下文快照（JSON 可序列化） */
  context: Record<string, unknown>;
  /** 预算快照 */
  budgetSnapshot: {
    tokens: number;
    timeMs: number;
    toolCalls: number;
    modelCalls: number;
    steps: number;
  };
  /** 状态 */
  status: 'running' | 'paused' | 'crashed';
  /** 时间戳 */
  createdAt: string;
  updatedAt: string;
}

export class ContinuationManager {
  private readonly store: CheckpointStore;
  private readonly verifier: RecoveryVerifier;
  private stepCount = 0;

  constructor(options: ContinuationManagerOptions) {
    this.store = options.checkpointStore;
    this.verifier = options.recoveryVerifier;
  }

  /**
   * 创建新运行（首次启动）。
   * 返回 runId，后续 saveCheckpoint/resume 都用它。
   */
  startRun(requirementId: string): string {
    const runId = `run_${randomUUID().replace(/-/g, '').slice(0, 12)}`;
    const env = this.captureEnvironment();

    this.store.create({
      workflowRunId: runId,
      workflowId: 'autonomous',
      currentStepId: 'init',
      completedSteps: [],
      environmentSnapshot: env,
      policyVersion: 'v1',
      idempotencyKeys: [],
    });

    return runId;
  }

  /** @deprecated Compatibility counter only; this method does not persist progress. */
  onStep(_stepId: string, _completedStepIds: string[]): void {
    this.stepCount++;
  }

  /** 手动保存检查点 */
  saveCheckpoint(params: {
    runId: string;
    requirementId: string;
    currentStepId: string;
    completedStepIds: string[];
    idempotencyKeys: string[];
    context?: Record<string, unknown>;
  }): void {
    this.store.create({
      workflowRunId: params.runId,
      workflowId: 'autonomous',
      currentStepId: params.currentStepId,
      completedSteps: params.completedStepIds,
      environmentSnapshot: this.captureEnvironment(),
      policyVersion: 'v1',
      idempotencyKeys: params.idempotencyKeys,
    });
  }

  /**
   * 恢复前验证（门禁）。
   *
   * @throws ForgeError('RECOVERY_ENV_INCOMPATIBLE' | 'RECOVERY_POLICY_MISMATCH') 不可恢复时
   */
  verifyRecoverable(runId: string): boolean {
    const cp = this.store.getLatestByRun(runId);
    if (!cp) {
      throw new ForgeError('REQUIREMENT_TRACE_NOT_FOUND', `找不到运行的检查点: ${runId}`);
    }
    const verification = this.verifier.verify(cp);
    if (!verification.safe) {
      throw new ForgeError(
        'RECOVERY_ENV_INCOMPATIBLE',
        `恢复前验证失败：${verification.reasons.join('；')}`,
        { details: verification as unknown as Record<string, unknown> },
      );
    }
    return true;
  }

  /** @deprecated Compatibility counter reset only; the host must pause execution and persist its checkpoint. */
  pause(runId: string): void {
    this.stepCount = 0;
  }

  /**
   * 捕获当前环境快照（用于恢复验证）。
   * 复用 v0.4.0 RecoveryVerifier 的检查点格式。
   */
  private captureEnvironment(): EnvironmentSnapshot {
    return {
      os: process.platform,
      nodeVersion: process.version,
      workspacePath: process.cwd(),
      envKeys: Object.keys(process.env).filter((k) =>
        // 只记录非敏感环境变量名
        /^(NODE_|PATH|HOME|TEMP|USER|LANG|SHELL|FORGEX_)/i.test(k),
      ),
    };
  }
}

