/**
 * SSH 工具共用：主机白名单查找、主机配置转换、远端工作目录读取。
 *
 * ssh_inspect 与远端执行/文件工具共用这一份实现，避免"授权判断"出现两套逻辑
 * 导致一个工具放行、另一个工具拒绝的不一致行为。
 */
import type { JsonValue, RemoteHostConfig, ToolContext, ToolOutcome } from '@forgex/shared';
import type { SshHostConfig } from '@forgex/devops';
import { normalizeRemoteRoot } from '@forgex/devops';
import { toolError } from '../tool-result.js';

export type RemoteHostLookup =
  | { ok: true; host: RemoteHostConfig }
  | { ok: false; outcome: ToolOutcome<JsonValue> };

/** 在策略白名单里查找目标主机（支持别名，大小写不敏感） */
export function lookupRemoteHost(ctx: ToolContext, target: string): RemoteHostLookup {
  const remoteHosts = ctx.policy.remoteHosts ?? [];
  if (remoteHosts.length === 0) {
    return {
      ok: false,
      outcome: toolError(
        'SSH_DISABLED',
        'SSH 远程能力未启用：策略配置中 remoteHosts 为空。请先在配置里添加授权主机（host、username、privateKeyPath、hostKeyFingerprint）。',
      ),
    };
  }
  const lower = target.toLowerCase();
  const host = remoteHosts.find((item) => item.host.toLowerCase() === lower)
    ?? remoteHosts.find((item) => (item.aliases ?? []).some((alias) => alias.toLowerCase() === lower));
  if (!host) {
    const allowed = remoteHosts.map((item) => item.host).join(', ');
    return {
      ok: false,
      outcome: toolError('SSH_HOST_NOT_AUTHORIZED', `主机 ${target} 未在授权白名单内。当前授权主机: ${allowed}`, {
        details: { requestedHost: target, allowedHosts: remoteHosts.map((item) => item.host) },
      }),
    };
  }
  return { ok: true, host };
}

/**
 * 构造 SshGuard / SshClient 需要的连接配置。
 * Guard 要求 host 本身也在别名列表内，这里合并去重保证这一点。
 */
export function toSshHostConfig(host: RemoteHostConfig): SshHostConfig {
  return {
    host: host.host,
    port: host.port ?? 22,
    username: host.username,
    privateKeyPath: host.privateKeyPath,
    hostKeyFingerprint: host.hostKeyFingerprint,
    allowedAliases: [...new Set([host.host, ...(host.aliases ?? [])])],
  };
}

export type RemoteRootLookup =
  | { ok: true; root: string }
  | { ok: false; outcome: ToolOutcome<JsonValue> };

/** 读取并校验远端工作目录；未配置时明确拒绝，而不是猜一个默认目录 */
export function requireRemoteRoot(host: RemoteHostConfig): RemoteRootLookup {
  if (!host.remoteRoot) {
    return {
      ok: false,
      outcome: toolError(
        'SSH_REMOTE_ROOT_MISSING',
        `主机 ${host.host} 未配置远端工作目录（remoteRoot）。请在主机配置里填写远端绝对路径（例如 /srv/app）后重试；只读诊断仍可用。`,
      ),
    };
  }
  try {
    return { ok: true, root: normalizeRemoteRoot(host.remoteRoot) };
  } catch (err) {
    return {
      ok: false,
      outcome: toolError(
        'SSH_ROOT_INVALID',
        err instanceof Error ? err.message : '远端工作目录配置无效',
      ),
    };
  }
}

/** 判断是否至少有一台主机开放了远端工作能力（配置了 remoteRoot） */
export function hasRemoteWorkHost(hosts: readonly RemoteHostConfig[] | undefined): boolean {
  return (hosts ?? []).some((host) => Boolean(host.remoteRoot));
}
