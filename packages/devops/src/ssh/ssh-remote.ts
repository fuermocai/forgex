/**
 * SSH 远端工作能力：远端工作目录守卫 + 结构化命令构造。
 *
 * 与 ssh-guard.ts 的分工：
 *   - ssh-guard：只读诊断动作白名单（固定命令模板），定位是"看"；
 *   - 本模块：让 Agent 在**已授权的远端工作目录内**真正干活（执行命令、读写文件）。
 *
 * 安全前提（缺一不可）：
 *   1. 主机必须配置 remoteRoot；所有路径都相对它解析；
 *   2. 路径不允许 `..`、控制字符，解析结果必须落在 root 之内；
 *   3. 远端命令只由 program + args 数组拼装，每个参数单独单引号转义，
 *      不存在"模型传一整条 shell 命令"的入口；
 *   4. 程序名只接受可执行文件名（不含路径分隔符与 shell 元字符）；
 *   5. 破坏性程序清单由工具层（tools）再拦一次，这里是结构层校验。
 *
 * 注意：SSH 的 exec 通道最终仍由远端登录 shell 执行，单引号转义是唯一屏障，
 * 因此上面的 2/3/4 三条必须同时成立，不能只依赖其中一条。
 */
import { ForgeError } from '@forgex/shared';

/** 远端绝对路径最大长度，与 ssh-guard 的路径上限保持一致 */
const MAX_PATH_LENGTH = 4096;

const CONTROL_CHARS = /[\x00-\x1f\x7f]/;

/** 程序名：只允许可执行文件名，禁止路径分隔符与 shell 元字符 */
export const REMOTE_PROGRAM_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,63}$/;

/** 规范化并校验远端工作目录（绝对路径，不允许 . / .. 段） */
export function normalizeRemoteRoot(raw: string): string {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > MAX_PATH_LENGTH) {
    throw new ForgeError('SSH_ROOT_INVALID', '远端工作目录无效');
  }
  if (CONTROL_CHARS.test(raw)) {
    throw new ForgeError('SSH_ROOT_INVALID', '远端工作目录包含非法控制字符');
  }
  if (!raw.startsWith('/')) {
    throw new ForgeError('SSH_ROOT_INVALID', '远端工作目录必须是绝对路径，例如 /srv/app');
  }
  const segments = raw.split('/').filter((segment) => segment.length > 0);
  if (segments.some((segment) => segment === '.' || segment === '..')) {
    throw new ForgeError('SSH_ROOT_INVALID', '远端工作目录不允许包含 . 或 .. 段');
  }
  return `/${segments.join('/')}`;
}

/** 判断 candidate 是否等于 root 或位于 root 之下 */
export function isInsideRemoteRoot(root: string, candidate: string): boolean {
  return candidate === root || candidate.startsWith(root === '/' ? '/' : `${root}/`);
}

/**
 * 把工具传入的路径解析成远端绝对路径，并保证不越出远端工作目录。
 *
 * 相对路径按 root 解析；绝对路径必须本身就落在 root 之内。
 * 任何 `..` 段一律拒绝——不做"解析后再判断"，避免多段组合绕过。
 */
export function resolveRemotePath(root: string, target: string): string {
  const normalizedRoot = normalizeRemoteRoot(root);
  const raw = target.trim();
  if (raw.length === 0 || raw.length > MAX_PATH_LENGTH) {
    throw new ForgeError('SSH_PATH_INVALID', '远端路径不能为空且长度受限');
  }
  if (CONTROL_CHARS.test(raw)) {
    throw new ForgeError('SSH_PATH_INVALID', '远端路径包含非法控制字符');
  }
  const absolute = raw.startsWith('/') ? raw : `${normalizedRoot}/${raw}`;
  const segments: string[] = [];
  for (const segment of absolute.split('/')) {
    if (segment.length === 0 || segment === '.') continue;
    if (segment === '..') {
      throw new ForgeError('SSH_PATH_DENIED', '远端路径不允许包含 ..');
    }
    segments.push(segment);
  }
  const resolved = `/${segments.join('/')}`;
  if (!isInsideRemoteRoot(normalizedRoot, resolved)) {
    throw new ForgeError(
      'SSH_PATH_DENIED',
      `远端路径 ${resolved} 不在授权的工作目录 ${normalizedRoot} 内`,
    );
  }
  return resolved;
}

/** 单个参数做 POSIX 单引号转义，杜绝 shell 注入 */
export function quoteRemoteArg(value: string): string {
  if (CONTROL_CHARS.test(value)) {
    throw new ForgeError('SSH_ARG_INVALID', '参数包含非法控制字符');
  }
  return `'${value.replace(/'/g, `'\\''`)}'`;
}

/**
 * 构造远端执行命令：`cd -- <cwd> && exec <program> <args...>`。
 *
 * 走 `exec` 是为了让远端 shell 不再做额外的分词或重定向解释；
 * 所有位置参数都已单引号转义，模型无法借参数拼接出新的命令。
 */
export function buildRemoteCommand(program: string, args: readonly string[], cwd: string): string {
  if (!REMOTE_PROGRAM_PATTERN.test(program)) {
    throw new ForgeError(
      'SSH_PROGRAM_INVALID',
      '远端程序名无效：只接受可执行文件名（如 git、pnpm、python3），不能包含路径或 shell 元字符',
    );
  }
  const quotedArgs = args.map(quoteRemoteArg);
  return [
    `cd -- ${quoteRemoteArg(cwd)}`,
    ['exec', quoteRemoteArg(program), ...quotedArgs].join(' '),
  ].join(' && ');
}
