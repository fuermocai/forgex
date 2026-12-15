import { SshClient } from '../../../../packages/devops/src/ssh/ssh-client.js';
import { SSH_PATH_REQUIREMENTS, SSH_PATH_UNAVAILABLE_EXIT, SshGuard } from '../../../../packages/devops/src/ssh/ssh-guard.js';
import { normalizeRemoteRoot, resolveRemotePath } from '../../../../packages/devops/src/ssh/ssh-remote.js';
import { redactText } from '../../../../packages/shared/src/utils/redact.js';
import { parseGitStatusOutput } from './desktop-git-service.js';
import type {
  GitStatusResult,
  RemoteDiagActionDto,
  RemoteDirectoryListing,
  SshDiagnosticResult,
  SshHostProfile,
} from '../shared/desktop-api.js';

function guardedHost(profile: SshHostProfile) {
  if (!profile.hostKeyFingerprint) throw new Error('请先核对并信任主机指纹');
  const { host, port, username, privateKeyPath, hostKeyFingerprint } = profile;
  return { host, port, username, privateKeyPath, hostKeyFingerprint };
}

/** SFTP 会话需要的连接配置：别名里同时包含地址与显示名，与工具侧保持一致 */
function fileHost(profile: SshHostProfile) {
  return { ...guardedHost(profile), allowedAliases: [...new Set([profile.host, profile.name])] };
}

/** Only emit fixed messages, even if a local file or the remote server supplies the error. */
function sshFailure(error: unknown): Error {
  const code = (error as { code?: unknown } | null)?.code;
  switch (code) {
    case 'TOOL_TIMEOUT': return new Error('SSH 连接超时，请检查主机、端口和网络');
    case 'SSH_HOSTKEY_MISMATCH': return new Error('主机指纹不匹配，连接已阻止。请重新核对指纹');
    case 'SSH_AUTH_FAILED': return new Error('私钥认证失败，请检查用户名、私钥文件、读取权限及是否有口令');
    case 'SSH_EXEC_FAILED': return new Error('远程诊断执行失败');
    case 'SSH_PATH_INVALID':
    case 'SSH_PATH_DENIED': return new Error('远程路径不在允许的诊断范围内');
    case 'SSH_ARG_INVALID':
    case 'SSH_ACTION_INVALID': return new Error('诊断动作或参数无效');
    case 'ABORTED': return new Error('SSH 操作已取消');
    default: return new Error('SSH 连接失败，请检查主机、端口和网络');
  }
}

function displayOutput(text: string, profile: SshHostProfile): string {
  const withoutKeys = text.replace(/-----BEGIN [^-\n]*PRIVATE KEY-----[\s\S]*?(?:-----END [^-\n]*PRIVATE KEY-----|$)/g, '[私钥已隐藏]');
  return redactText(withoutKeys.replaceAll(profile.privateKeyPath, '[私钥路径]'));
}

export class DesktopSshService {
  private readonly guard = new SshGuard();
  private readonly client = new SshClient();

  /** Read Git status in the user-selected remote project root. */
  async gitStatus(profile: SshHostProfile, remoteRoot: string, signal: AbortSignal): Promise<GitStatusResult> {
    const root = normalizeRemoteRoot(remoteRoot);
    const output = await this.runGit(profile, root, [
      '--no-pager', '--no-optional-locks', '-c', 'core.fsmonitor=false',
      'status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all',
    ], signal);
    return parseGitStatusOutput(output, root);
  }

  /** Read a selected tracked file's staged or unstaged diff. */
  async gitDiff(profile: SshHostProfile, remoteRoot: string, path: string, staged: boolean, signal: AbortSignal): Promise<string> {
    const root = normalizeRemoteRoot(remoteRoot);
    const file = validateRemoteGitPath(root, path);
    const status = await this.gitStatus(profile, root, signal);
    const entry = status.entries.find((candidate) => candidate.path === file);
    if (!entry) throw new Error('远端 Git 文件状态已变化，请刷新后重试');
    if (entry.indexStatus === '?') throw new Error('远端未跟踪文件暂不提供内容预览');
    const paths = [file];
    if (entry.originalPath) paths.push(validateRemoteGitPath(root, entry.originalPath));
    return this.runGit(profile, root, [
      '--no-pager', '--no-optional-locks', '--literal-pathspecs', '-c', 'core.fsmonitor=false',
      'diff', '--no-ext-diff', '--no-color', '--no-textconv', ...(staged ? ['--cached'] : []),
      '--', ...paths,
    ], signal);
  }

  async probeHostKey(profile: SshHostProfile, signal: AbortSignal) {
    try {
      return await this.client.probeHostKey(profile, signal);
    } catch (err) { throw sshFailure(err); }
  }

  async testConnection(profile: SshHostProfile, signal: AbortSignal) {
    const host = guardedHost(profile);
    try {
      await this.client.testConnection(host, signal);
      return { ok: true } as const;
    } catch (err) { throw sshFailure(err); }
  }

  /**
   * 列出远端某一层目录里的子目录，用于让用户从根目录开始自由选择项目路径。
   *
   * 只读、只返回目录、不跟随软链接；路径本身只做结构校验（绝对路径、无 . / ..），
   * 不含工作目录限制——这里的用途是"选择"，真正的授权边界由用户最终选定的项目目录决定。
   */
  async listDirectories(profile: SshHostProfile, path: string, signal: AbortSignal): Promise<RemoteDirectoryListing> {
    let normalized: string;
    try {
      normalized = normalizeRemoteRoot(path);
    } catch {
      throw new Error('远端目录必须是绝对路径，例如 /home 或 /srv');
    }
    let entries;
    try {
      entries = await this.client.withFileSession(fileHost(profile), signal, (session) => session.listDir(normalized));
    } catch (err) { throw sshFailure(err); }
    signal.throwIfAborted();
    const directories = entries
      .filter((entry) => entry.isDirectory)
      .map((entry) => ({ name: entry.path.slice(entry.path.lastIndexOf('/') + 1), path: entry.path }))
      .sort((left, right) => left.name.localeCompare(right.name));
    return {
      path: normalized,
      parent: normalized === '/' ? null : normalized.slice(0, normalized.lastIndexOf('/')) || '/',
      entries: directories.slice(0, 500),
    };
  }

  async diagnose(profile: SshHostProfile, action: RemoteDiagActionDto, signal: AbortSignal): Promise<SshDiagnosticResult> {
    const spec = { host: guardedHost(profile), action };
    let result;
    try {
      const guarded = this.guard.validate(spec);
      result = await this.client.execute(spec, guarded, signal);
    } catch (err) { throw sshFailure(err); }
    signal.throwIfAborted();
    const { exitCode, truncated, durationMs, timedOut } = result;
    // 126/127 also cover a login shell that cannot invoke /bin/sh for the preflight.
    if ('path' in action && (exitCode === SSH_PATH_UNAVAILABLE_EXIT || exitCode === 126 || exitCode === 127)) {
      throw new Error(SSH_PATH_REQUIREMENTS);
    }
    return { action: action.action, stdout: displayOutput(result.stdout, profile), stderr: displayOutput(result.stderr, profile),
      exitCode, truncated, durationMs, timedOut };
  }

  private async runGit(profile: SshHostProfile, cwd: string, args: string[], signal: AbortSignal): Promise<string> {
    let result;
    try {
      result = await this.client.execProgram(fileHost(profile), {
        program: 'git', args, cwd, timeoutMs: 15_000, maxOutputBytes: 256 * 1024,
      }, signal);
    } catch (error) {
      throw sshFailure(error);
    }
    signal.throwIfAborted();
    if (result.connectionError) throw new Error('SSH 连接失败，无法读取远端 Git 状态');
    if (result.timedOut) throw new Error('读取远端 Git 状态超时');
    if (result.truncated) throw new Error('远端 Git 输出超过大小限制，请缩小变更范围后重试');
    if (result.exitCode !== 0) throw new Error('远端目录不是 Git 仓库，或当前账号无法读取 Git 状态');
    return displayOutput(result.stdout, profile);
  }
}

function validateRemoteGitPath(root: string, path: string): string {
  if (typeof path !== 'string' || path.length === 0 || path.length > 4096
    || path.startsWith('/') || /[\x00-\x1f\x7f]/.test(path)) {
    throw new Error('远端 Git 路径格式无效');
  }
  const segments = path.split('/');
  if (segments.some((segment) => !segment || segment === '.' || segment === '..' || segment.toLowerCase() === '.git')) {
    throw new Error('远端 Git 路径包含无效目录段');
  }
  resolveRemotePath(root, path);
  return path;
}
