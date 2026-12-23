import { realpathSync } from 'node:fs';
import { basename, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { ForgeError } from '@forgex/shared';

const RUN_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9_-]{0,63}$/;

/** 把路径规范化为真实绝对路径（不存在时回退到 resolve，避免 ENOENT） */
export function canonicalPath(target: string): string {
  const abs = resolve(target);
  try {
    return realpathSync.native(abs);
  } catch {
    return abs;
  }
}

/** runId → 目录名（同时是"路径属于该任务"的判据） */
export function worktreeDirName(runId: string): string {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new ForgeError('WORKTREE_PATH_INVALID', `非法 runId: ${JSON.stringify(runId)}`, {
      details: { runId },
    });
  }
  return `run-${runId}`;
}

/**
 * 校验 target 确实在 root 内（且不等于 root）。
 *
 * 用 realpath 比较，防止 `root/link -> /etc` 这种软链接逃逸；
 * Windows 下大小写不敏感，统一做 case-fold 比较。
 */
export async function assertPathInsideRoot(root: string, target: string): Promise<string> {
  if (!root || !isAbsolute(root) || !isAbsolute(target)) {
    throw new ForgeError('WORKTREE_PATH_INVALID', 'worktree 根目录与目标路径都必须是绝对路径', {
      details: { root, target },
    });
  }
  const realRoot = canonicalPath(root);
  // 目标可能尚未创建：先规范化其父目录，再拼回文件名，避免 realpath 失败
  const targetParent = canonicalPath(join(target, '..'));
  const realTarget = canonicalPath(join(targetParent, basename(target)));

  const rel = relative(realRoot, realTarget);
  const escapes =
    rel === '' ||
    rel === '..' ||
    rel.startsWith(`..${sep}`) ||
    isAbsolute(rel) ||
    (process.platform === 'win32' && rel.toLowerCase() === '..');
  if (escapes) {
    throw new ForgeError(
      'WORKTREE_PATH_INVALID',
      `worktree 路径越界：${realTarget} 不在 ForgeX 管理目录 ${realRoot} 内`,
      { details: { root: realRoot, target: realTarget, relative: rel } },
    );
  }
  return realTarget;
}

