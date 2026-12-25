/**
 * GitWorktreeProvider：Git Worktree 沙箱提供者（v0.4.0 Phase 2）。
 *
 * 使用 `git worktree add` 在授权工作区内创建隔离的工作树，
 * 任务结束后 `git worktree remove` + 删除分支。
 *
 * 安全约束：
 *   - worktree 路径必须在授权工作区内（通过 WorkspaceGuard 校验）；
 *   - Git Worktree 只做代码隔离，不替代 OS 级沙箱；
 *   - 执行命令仍须通过 SandboxManager（使用 Rust executor）。
 */
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { rm } from 'node:fs/promises';
import { ForgeError } from '@forgex/shared';
import type { WorkspaceGuard } from '@forgex/security';
import type { Sandbox, SandboxSpec, SandboxTeardownResult } from '../types.js';
import type { SandboxProvider } from './sandbox-provider.js';

export class GitWorktreeProvider implements SandboxProvider {
  readonly type = 'git_worktree' as const;
  private readonly workspaceGuard: WorkspaceGuard;

  constructor(workspaceGuard: WorkspaceGuard) {
    this.workspaceGuard = workspaceGuard;
  }

  async isAvailable(): Promise<boolean> {
    return new Promise((resolve) => {
      const gitName = process.platform === 'win32' ? 'git.exe' : 'git';
      const child = spawn(gitName, ['--version'], {
        shell: false,
        windowsHide: true,
        stdio: 'ignore',
      });
      child.on('error', () => resolve(false));
      child.on('close', (code) => resolve(code === 0));
    });
  }

  async create(spec: SandboxSpec): Promise<Sandbox> {
    const branchName = `forgex-sandbox-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const worktreeName = `forgex-worktree-${randomUUID().replace(/-/g, '').slice(0, 8)}`;
    const workDir = join(spec.workspaceRoot, worktreeName);

    // 校验 worktree 路径在授权工作区内
    await this.workspaceGuard.resolve(workDir, 'write');

    // git worktree add -b <branch> <path>
    const result = await this.runGit([
      'worktree',
      'add',
      '-b',
      branchName,
      workDir,
    ], spec.workspaceRoot);

    if (result.code !== 0) {
      throw new ForgeError(
        'TOOL_FAILED',
        `git worktree add 失败: ${result.stderr}`,
        { details: { branch: branchName, workDir } },
      );
    }

    return {
      id: `sandbox_${randomUUID().replace(/-/g, '').slice(0, 8)}`,
      type: 'git_worktree',
      workDir,
      workspaceRoot: spec.workspaceRoot,
      destroyed: false,
    };
  }

  /**
   * 销毁 worktree（审计项 18·Z2：与 CLI 的严格复核保持一致）。
   *
   * 旧实现 `git worktree remove` 失败也 `destroyed = true`，属于"尽力而为 + 静默成功"，
   * 与 `review-worktree.ts` 里"删不掉就抛错"的严格语义并存，调用方很容易以为清干净了。
   * 现在统一为：执行 → prune 元数据 → 回读验证 → 只有目录确实消失才算成功。
   */
  async destroy(sandbox: Sandbox): Promise<SandboxTeardownResult> {
    if (sandbox.destroyed) return { removed: true };

    const errors: string[] = [];
    const removed = await this.tryGit(['worktree', 'remove', '--force', sandbox.workDir], sandbox.workspaceRoot);
    if (removed.code !== 0) errors.push(`git worktree remove: ${removed.stderr || `exit ${removed.code}`}`);

    // 目录可能已经被手工删掉、或 remove 因锁文件失败：prune 清掉 .git/worktrees 里的陈旧登记
    const pruned = await this.tryGit(['worktree', 'prune'], sandbox.workspaceRoot);
    if (pruned.code !== 0) errors.push(`git worktree prune: ${pruned.stderr || `exit ${pruned.code}`}`);

    if (existsSync(sandbox.workDir)) {
      try {
        await rm(sandbox.workDir, { recursive: true, force: true });
      } catch (error) {
        errors.push(`rm: ${error instanceof Error ? error.message : String(error)}`);
      }
    }

    // 回读验证：不看命令退出码，看现场
    if (existsSync(sandbox.workDir)) {
      return {
        removed: false,
        reason: errors.join(' | ') || '工作目录仍然存在',
        leftoverPath: sandbox.workDir,
      };
    }

    sandbox.destroyed = true;
    return { removed: true };
  }

  /** 执行 git 命令，并把"启动失败"折算成非零退出码 + 原因（清理路径不能因此抛异常） */
  private async tryGit(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
    try {
      return await this.runGit(args, cwd);
    } catch (error) {
      return { code: -1, stdout: '', stderr: error instanceof Error ? error.message : String(error) };
    }
  }

  /** 执行 git 命令 */
  private runGit(args: string[], cwd: string): Promise<{ code: number; stdout: string; stderr: string }> {
    return new Promise((resolve, reject) => {
      const gitName = process.platform === 'win32' ? 'git.exe' : 'git';
      const child = spawn(gitName, args, {
        shell: false,
        windowsHide: true,
        cwd,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (d) => (stdout += d.toString()));
      child.stderr.on('data', (d) => (stderr += d.toString()));

      child.on('error', (err) => reject(err));
      child.on('close', (code) => {
        resolve({ code: code ?? -1, stdout, stderr });
      });
    });
  }
}
