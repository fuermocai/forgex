/**
 * SandboxProvider：沙箱提供者接口（v0.4.0 Phase 2）。
 *
 * 不同的隔离级别有不同的实现：
 *   - TempDirProvider：临时目录隔离（最低级别）
 *   - GitWorktreeProvider：Git Worktree 代码隔离
 *   - OsSandboxProvider：OS 级沙箱（Linux bubblewrap、macOS Seatbelt、Windows WSL 2 bubblewrap）
 *
 * 安全约束：
 *   - create 返回的 Sandbox.workDir 必须在授权工作区内；
 *   - destroy 必须清理所有临时资源，并**回读验证**是否真的清干净（见 SandboxTeardownResult）；
 *   - destroy 不再"尽力而为后静默成功"：失败要如实返回，由调用方记录或升级处理；
 *   - 不允许 Provider 自行修改系统安全机制。
 */
import type { Sandbox, SandboxSpec, SandboxTeardownResult } from '../types.js';

export interface SandboxProvider {
  /** 提供者类型 */
  readonly type: Sandbox['type'];

  /**
   * 创建沙箱。
   * @param spec 沙箱规格
   * @returns 沙箱实例
   */
  create(spec: SandboxSpec): Promise<Sandbox>;

  /**
   * 销毁沙箱，清理所有资源。
   *
   * 返回体是"验证过的结论"而不是执行过的动作：只有清理后 `workDir` 确实不存在，
   * 才可以 `removed: true`。幂等——对已销毁的沙箱再次调用返回 `removed: true`。
   *
   * @param sandbox 要销毁的沙箱
   */
  destroy(sandbox: Sandbox): Promise<SandboxTeardownResult>;

  /**
   * 检查该 Provider 是否可用。
   */
  isAvailable(): Promise<boolean>;
}
