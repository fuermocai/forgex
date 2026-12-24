/**
 * SSH 远端工作工具：在**已授权远端工作目录**内执行命令、读写与修改文件。
 *
 * 与 ssh-inspect（只读诊断）不同，这些工具会产生远端副作用，因此：
 *   1. 主机必须同时配置 hostKeyFingerprint 与 remoteRoot，缺一不可；
 *   2. 所有远端路径经 resolveRemotePath 解析，禁止 `..`，并对软链接做 realpath 复核；
 *   3. 命令只接受 program + args（无 shell 字符串），参数逐个单引号转义；
 *   4. 破坏性程序与递归强制删除参数在**所有权限模式**下硬性拒绝；
 *   5. 是否需要人工审批由既有 PolicyEngine 按权限模式判定（本工具不自行放行）：
 *      readonly 拒绝、standard 询问、trusted 按 requireApprovalFor*、yolo 放行。
 *
 * 注意：这里没有本地 OS 沙箱。远端命令在远端主机上以登录用户权限运行，
 * 沙箱隔离语义与本地 run_command 不同，不能宣称二者等价。
 */
import { z } from 'zod';
import type { JsonValue, RemoteHostConfig, ToolContext, ToolDefinition, ToolOutcome } from '@forgex/shared';
import { createUnifiedDiff } from '@forgex/shared';
import { SshClient, isInsideRemoteRoot, resolveRemotePath } from '@forgex/devops';
import type { RemoteFileSession, RemotePathStat, SshHostConfig } from '@forgex/devops';
import { DEFAULT_DENIED_ARG_PATTERNS, HARD_DENIED_PROGRAMS, programBasename } from '@forgex/security';
import { errorToOutcome, toolError, toolOk } from '../tool-result.js';
import { lookupRemoteHost, requireRemoteRoot, toSshHostConfig } from './ssh-host.js';

/** 远端文件上限：与本地 edit_file / write_file 保持同级（2MB） */
const MAX_FILE_BYTES = 2 * 1024 * 1024;
const MAX_OUTPUT_BYTES = 128 * 1024;
const MAX_EXEC_TIMEOUT_MS = 120_000;
const MAX_LIST_ENTRIES = 200;

const DENIED_PROGRAMS = new Set(HARD_DENIED_PROGRAMS);
const DENIED_ARG_PATTERNS = DEFAULT_DENIED_ARG_PATTERNS.map((pattern) => new RegExp(pattern));

interface PreparedHost {
  host: RemoteHostConfig;
  sshHost: SshHostConfig;
  root: string;
}

type PrepareResult = { ok: true; prepared: PreparedHost } | { ok: false; outcome: ToolOutcome<JsonValue> };

/** 主机授权 + 远端工作目录校验（所有远端工作工具的第一步） */
function prepareHost(ctx: ToolContext, target: string): PrepareResult {
  const lookup = lookupRemoteHost(ctx, target);
  if (!lookup.ok) return { ok: false, outcome: lookup.outcome };
  const root = requireRemoteRoot(lookup.host);
  if (!root.ok) return { ok: false, outcome: root.outcome };
  return {
    ok: true,
    prepared: { host: lookup.host, sshHost: toSshHostConfig(lookup.host), root: root.root },
  };
}

/**
 * 破坏性程序硬性拦截（在所有权限模式下生效）。
 * 返回错误结果表示必须拒绝；返回 null 表示放行到后续结构校验。
 */
function denyDestructive(program: string, args: readonly string[]): ToolOutcome<JsonValue> | null {
  const base = programBasename(program);
  if (DENIED_PROGRAMS.has(base)) {
    return toolError(
      'SSH_PROGRAM_DENIED',
      `远端不允许执行 ${base}：它属于破坏性或系统级程序，所有权限模式下都被拒绝。确需该操作请人工登录处理。`,
    );
  }
  const joined = args.join(' ');
  for (const pattern of DENIED_ARG_PATTERNS) {
    if (pattern.test(joined)) {
      return toolError('SSH_ARG_DENIED', `参数命中硬性拒绝规则（${pattern.source}）：禁止递归强制删除等高危组合`);
    }
  }
  const recursive = args.some((arg) => /^(-[a-zA-Z]*[rR][a-zA-Z]*|--recursive)$/.test(arg));
  const force = args.some((arg) => /^(-[a-zA-Z]*f[a-zA-Z]*|--force)$/.test(arg));
  if (base === 'rm' && recursive && force) {
    return toolError('SSH_ARG_DENIED', '远端禁止 rm 递归强制删除（-r 与 -f 组合）；请先确认目标，改用精确路径逐个删除');
  }
  return null;
}

/** 父目录（远端绝对路径） */
function parentOf(path: string): string {
  const index = path.lastIndexOf('/');
  return index <= 0 ? '/' : path.slice(0, index);
}

/** 校验父目录真实路径仍在工作目录内，防止软链接逃逸 */
async function assertRealInsideRoot(
  session: RemoteFileSession,
  rootReal: string,
  target: string,
): Promise<void> {
  const real = await session.realpath(target);
  if (!isInsideRemoteRoot(rootReal, real)) {
    throw new Error(`远端路径经软链接解析后越出工作目录：${real}`);
  }
}

/** 解析远端工作目录的真实路径（目录必须存在） */
async function resolveRootReal(session: RemoteFileSession, root: string): Promise<string> {
  try {
    return await session.realpath(root);
  } catch {
    throw new Error(`远端工作目录不存在或不可访问：${root}`);
  }
}

function describeStat(entry: RemotePathStat): string {
  return `${entry.isDirectory ? 'dir ' : 'file'} ${entry.size}`;
}

/* ------------------------------------------------------------------ */
/* ssh_exec                                                            */
/* ------------------------------------------------------------------ */

const execSchema = z.object({
  host: z.string().min(1).max(253).describe('目标主机（必须是已授权的 SSH 主机）'),
  program: z.string().min(1).max(64)
    .describe('远端可执行程序名，如 git、pnpm、python3、pytest；不能包含路径或 shell 元字符'),
  args: z.array(z.string().max(4096)).max(200).default([])
    .describe('参数数组，每项单独传递，不做 shell 展开或管道'),
  cwd: z.string().max(4096).optional()
    .describe('远端工作目录内的相对路径；默认远端工作目录本身，不能越出该目录'),
  timeoutMs: z.number().int().min(1000).max(MAX_EXEC_TIMEOUT_MS).optional()
    .describe('超时毫秒数；仍受策略上限约束'),
});

type ExecInput = z.infer<typeof execSchema>;

export function createSshExecTool(): ToolDefinition<ExecInput> {
  return {
    name: 'ssh_exec',
    description:
      '在已授权远端主机的远端工作目录内执行一个程序（只接受 program + args 数组，不接受 shell 命令字符串）。' +
      '适用于远端构建、测试、git 等操作；输出按上限截断。' +
      '破坏性程序（mkfs、dd、shutdown、systemctl、iptables 等）与递归强制删除在所有权限模式下都会被拒绝。' +
      '是否需要人工审批取决于当前权限模式。',
    parameters: execSchema as unknown as ToolDefinition<ExecInput>['parameters'],
    riskLevel: 'execute',
    // 远端执行：不走本地程序黑名单（破坏性程序由工具自身远端校验拦截）
    commandPolicy: 'remote',
    timeoutMs: MAX_EXEC_TIMEOUT_MS,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    tags: ['devops', 'remote', 'ssh', 'execute'],
    getResourceAccess: (input) => [{ resource: `ssh:${input.host}`, mode: 'exclusive' }],
    getApprovalPreview: (input, ctx) => {
      const prepared = prepareHost(ctx, input.host);
      if (!prepared.ok) return `无法生成预览：${prepared.outcome.summary}`;
      try {
        const cwd = resolveRemotePath(prepared.prepared.root, input.cwd ?? '.');
        return [
          `远端主机：${input.host}`,
          `工作目录：${cwd}`,
          `程序：${input.program}`,
          `参数：${input.args.length > 0 ? input.args.map((arg) => JSON.stringify(arg)).join(' ') : '（无）'}`,
        ].join('\n');
      } catch (err) {
        return `无法生成预览：${err instanceof Error ? err.message : String(err)}`;
      }
    },
    async execute(input: ExecInput, ctx: ToolContext): Promise<ToolOutcome<JsonValue>> {
      try {
        const prepared = prepareHost(ctx, input.host);
        if (!prepared.ok) return prepared.outcome;
        const { sshHost, root } = prepared.prepared;

        const denied = denyDestructive(input.program, input.args);
        if (denied) return denied;

        const cwd = resolveRemotePath(root, input.cwd ?? '.');
        const timeoutMs = Math.min(input.timeoutMs ?? ctx.policy.commandTimeoutMs, ctx.policy.commandTimeoutMs, MAX_EXEC_TIMEOUT_MS);

        const client = new SshClient();
        const result = await client.execProgram(
          sshHost,
          { program: input.program, args: input.args, cwd, timeoutMs, maxOutputBytes: MAX_OUTPUT_BYTES },
          ctx.signal,
        );
        if (result.connectionError) {
          return toolError('SSH_CONNECTION_FAILED', `SSH 连接失败：${result.connectionError}`, {
            details: { host: input.host, program: input.program },
          });
        }
        if (result.timedOut) {
          return toolError('SSH_TIMEOUT', `远端命令超过 ${timeoutMs}ms 未结束，已中断`, {
            retryable: true,
            details: { host: input.host, program: input.program, cwd },
          });
        }

        const exit = result.exitCode === null ? '未知退出码' : `退出码 ${result.exitCode}`;
        return toolOk(
          `ssh ${input.host}: ${input.program} ${exit}（${result.durationMs}ms）${result.truncated ? '，输出已截断' : ''}`,
          {
            host: input.host,
            program: input.program,
            args: input.args,
            cwd,
            exitCode: result.exitCode,
            durationMs: result.durationMs,
            truncated: result.truncated,
            stdout: result.stdout,
            stderr: result.stderr,
          },
          result.truncated,
        );
      } catch (err) {
        return errorToOutcome(err);
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* ssh_read_file                                                       */
/* ------------------------------------------------------------------ */

const readSchema = z.object({
  host: z.string().min(1).max(253),
  remotePath: z.string().min(1).max(4096).describe('远端文件路径：相对远端工作目录，或该目录内的绝对路径'),
  offset: z.number().int().min(1).optional().describe('起始行号（从 1 开始）'),
  limit: z.number().int().min(1).max(2000).optional().describe('最多读取的行数，默认 400'),
});

type ReadInput = z.infer<typeof readSchema>;

export function createSshReadFileTool(): ToolDefinition<ReadInput> {
  return {
    name: 'ssh_read_file',
    description:
      '读取已授权远端主机工作目录内的文本文件，支持按行范围读取。' +
      '只能访问配置的远端工作目录（remoteRoot）内的路径，越界与 .. 会被拒绝。',
    parameters: readSchema as unknown as ToolDefinition<ReadInput>['parameters'],
    riskLevel: 'read',
    timeoutMs: 60_000,
    maxOutputBytes: MAX_OUTPUT_BYTES,
    tags: ['devops', 'remote', 'ssh', 'read'],
    async execute(input: ReadInput, ctx: ToolContext): Promise<ToolOutcome<JsonValue>> {
      try {
        const prepared = prepareHost(ctx, input.host);
        if (!prepared.ok) return prepared.outcome;
        const { sshHost, root } = prepared.prepared;
        const path = resolveRemotePath(root, input.remotePath);

        const client = new SshClient();
        const result = await client.withFileSession(sshHost, ctx.signal, (session) => session.readText(path, {
          startLine: input.offset ?? 1,
          limit: Math.min(input.limit ?? 400, 2000),
          maxBytes: MAX_OUTPUT_BYTES,
        }));

        const total = result.totalLines === null ? '未知' : String(result.totalLines);
        return toolOk(
          result.text.length === 0
            ? `远端文件 ${path} 在指定范围内没有内容（共 ${total} 行）`
            : `读取 ${path} 第 ${result.startLine}-${result.endLine} 行（共 ${total} 行）${result.truncated ? '，已达读取上限' : ''}`,
          {
            host: input.host,
            path,
            startLine: result.startLine,
            endLine: result.endLine,
            totalLines: result.totalLines,
            content: result.text,
            sizeBytes: result.sizeBytes,
          },
          result.truncated,
        );
      } catch (err) {
        return errorToOutcome(err);
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* ssh_list_dir                                                        */
/* ------------------------------------------------------------------ */

const listSchema = z.object({
  host: z.string().min(1).max(253),
  remotePath: z.string().max(4096).default('.').describe('远端目录（相对远端工作目录），默认工作目录本身'),
});

type ListInput = z.infer<typeof listSchema>;

export function createSshListDirTool(): ToolDefinition<ListInput> {
  return {
    name: 'ssh_list_dir',
    description:
      '列出已授权远端主机工作目录内某个目录的直接子项（不递归），用于定位远端代码与文件。' +
      '只能访问配置的远端工作目录内的路径。',
    parameters: listSchema as unknown as ToolDefinition<ListInput>['parameters'],
    riskLevel: 'read',
    timeoutMs: 60_000,
    maxOutputBytes: 96 * 1024,
    tags: ['devops', 'remote', 'ssh', 'read'],
    async execute(input: ListInput, ctx: ToolContext): Promise<ToolOutcome<JsonValue>> {
      try {
        const prepared = prepareHost(ctx, input.host);
        if (!prepared.ok) return prepared.outcome;
        const { sshHost, root } = prepared.prepared;
        const path = resolveRemotePath(root, input.remotePath);

        const client = new SshClient();
        const entries = await client.withFileSession(sshHost, ctx.signal, async (session) => {
          const stat = await session.stat(path);
          if (!stat) throw new Error(`远端目录不存在：${path}`);
          if (!stat.isDirectory) throw new Error(`远端路径不是目录：${path}`);
          return session.listDir(path);
        });

        const sorted = [...entries].sort((left, right) => {
          if (left.isDirectory !== right.isDirectory) return left.isDirectory ? -1 : 1;
          return left.path.localeCompare(right.path);
        });
        const shown = sorted.slice(0, MAX_LIST_ENTRIES);
        const names = shown.map((entry) => `${entry.path}${entry.isDirectory ? '/' : ''} (${describeStat(entry)})`);
        return toolOk(
          `远端目录 ${path} 共 ${sorted.length} 项${sorted.length > shown.length ? `（仅显示前 ${shown.length} 项）` : ''}`,
          {
            host: input.host,
            path,
            total: sorted.length,
            entries: shown.map((entry) => ({
              path: entry.path,
              type: entry.isDirectory ? 'directory' : 'file',
              size: entry.size,
              modifiedMs: entry.modifiedMs,
            })),
            listing: names,
          },
          sorted.length > shown.length,
        );
      } catch (err) {
        return errorToOutcome(err);
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* ssh_write_file                                                      */
/* ------------------------------------------------------------------ */

const writeSchema = z.object({
  host: z.string().min(1).max(253),
  remotePath: z.string().min(1).max(4096).describe('远端文件路径（相对远端工作目录或该目录内的绝对路径）'),
  content: z.string().max(MAX_FILE_BYTES).describe('完整文件内容（UTF-8）；会覆盖已有文件（需 overwrite=true）'),
  overwrite: z.boolean().default(false).describe('目标已存在时是否允许覆盖，默认 false'),
  createDirs: z.boolean().default(false).describe('父目录不存在时是否自动创建，默认 false'),
});

type WriteInput = z.infer<typeof writeSchema>;

export function createSshWriteFileTool(): ToolDefinition<WriteInput> {
  return {
    name: 'ssh_write_file',
    description:
      '在已授权远端主机的工作目录内创建或覆盖文本文件。' +
      '默认不覆盖已有文件、不自动创建父目录（需显式 overwrite / createDirs）。' +
      '修改已有文件优先用 ssh_edit_file，避免整文件覆盖造成内容丢失。',
    parameters: writeSchema as unknown as ToolDefinition<WriteInput>['parameters'],
    riskLevel: 'write',
    // 目标是远端主机路径，本地工作区越界检查不适用；范围由 ssh:host:path 资源声明约束。
    pathScope: 'virtual',
    timeoutMs: 60_000,
    maxOutputBytes: 96 * 1024,
    tags: ['devops', 'remote', 'ssh', 'write'],
    getResourceAccess: (input) => [{ resource: `ssh:${input.host}:${input.remotePath}`, mode: 'write' }],
    getApprovalPreview: (input) => [
      `远端主机：${input.host}`,
      `写入路径：${input.remotePath}`,
      `内容：${input.content.length} 字符（${Buffer.byteLength(input.content, 'utf8')} 字节）`,
      `覆盖已有文件：${input.overwrite ? '是' : '否'}；自动创建父目录：${input.createDirs ? '是' : '否'}`,
    ].join('\n'),
    async execute(input: WriteInput, ctx: ToolContext): Promise<ToolOutcome<JsonValue>> {
      try {
        const prepared = prepareHost(ctx, input.host);
        if (!prepared.ok) return prepared.outcome;
        const { sshHost, root } = prepared.prepared;
        const path = resolveRemotePath(root, input.remotePath);
        const parent = parentOf(path);
        const client = new SshClient();

        if (input.createDirs) {
          const mkdir = await client.execProgram(
            sshHost,
            { program: 'mkdir', args: ['-p', '--', parent], cwd: root, timeoutMs: 30_000 },
            ctx.signal,
          );
          if (mkdir.exitCode !== 0) {
            return toolError('SSH_SFTP_FAILED', `无法创建远端父目录（${parent}）：${mkdir.stderr || 'mkdir 失败'}`);
          }
        }

        const result = await client.withFileSession(sshHost, ctx.signal, async (session) => {
          const rootReal = await resolveRootReal(session, root);
          const parentStat = await session.stat(parent);
          if (!parentStat) {
            throw new Error(`远端父目录不存在：${parent}（可设置 createDirs=true 自动创建）`);
          }
          if (!parentStat.isDirectory) throw new Error(`远端父路径不是目录：${parent}`);
          await assertRealInsideRoot(session, rootReal, parent);

          const existing = await session.stat(path);
          if (existing?.isDirectory) throw new Error(`远端路径是目录，不能写入文件：${path}`);
          if (existing && !input.overwrite) {
            throw new Error(`远端文件已存在：${path}（如需覆盖请设置 overwrite=true，或改用 ssh_edit_file）`);
          }
          if (existing) await assertRealInsideRoot(session, rootReal, path);
          return session.writeText(path, input.content);
        });

        return toolOk(
          `已写入远端文件 ${path}（${result.bytes} 字节${input.overwrite ? '，覆盖' : ''}）`,
          { host: input.host, path, bytes: result.bytes, overwritten: input.overwrite },
        );
      } catch (err) {
        return errorToOutcome(err);
      }
    },
  };
}

/* ------------------------------------------------------------------ */
/* ssh_edit_file                                                       */
/* ------------------------------------------------------------------ */

const editSchema = z.object({
  host: z.string().min(1).max(253),
  remotePath: z.string().min(1).max(4096).describe('远端文件路径（相对远端工作目录或该目录内的绝对路径）'),
  oldText: z.string().min(1).max(MAX_FILE_BYTES).describe('要被替换的原文，必须与远端文件内容完全一致（含缩进）'),
  newText: z.string().max(MAX_FILE_BYTES).describe('替换后的文本；传空字符串表示删除该段'),
  replaceAll: z.boolean().default(false).describe('oldText 出现多次时是否全部替换，默认 false'),
});

type EditInput = z.infer<typeof editSchema>;

/** 统计不重叠出现次数 */
function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const index = haystack.indexOf(needle, from);
    if (index === -1) return count;
    count += 1;
    from = index + needle.length;
  }
}

export function createSshEditFileTool(): ToolDefinition<EditInput> {
  return {
    name: 'ssh_edit_file',
    description:
      '对已授权远端主机工作目录内的文本文件做精确替换（类似本地 edit_file）。' +
      'oldText 必须唯一匹配（除非 replaceAll=true），执行后返回 unified diff。' +
      '适合修复远端 Bug、调整配置；文件超过 2MB 请改用 ssh_exec 配合专用工具处理。',
    parameters: editSchema as unknown as ToolDefinition<EditInput>['parameters'],
    riskLevel: 'write',
    pathScope: 'virtual',
    timeoutMs: 90_000,
    maxOutputBytes: 200 * 1024,
    tags: ['devops', 'remote', 'ssh', 'write'],
    getResourceAccess: (input) => [{ resource: `ssh:${input.host}:${input.remotePath}`, mode: 'write' }],
    getApprovalPreview: (input) => {
      const diff = createUnifiedDiff(input.oldText, input.newText, input.remotePath);
      return [
        `远端主机：${input.host}`,
        `修改路径：${input.remotePath}`,
        `替换范围：${input.replaceAll ? '全部匹配' : '仅唯一匹配'}`,
        diff.patch,
      ].join('\n');
    },
    async execute(input: EditInput, ctx: ToolContext): Promise<ToolOutcome<JsonValue>> {
      try {
        const prepared = prepareHost(ctx, input.host);
        if (!prepared.ok) return prepared.outcome;
        const { sshHost, root } = prepared.prepared;
        const path = resolveRemotePath(root, input.remotePath);
        const client = new SshClient();

        const outcome = await client.withFileSession(sshHost, ctx.signal, async (session) => {
          const rootReal = await resolveRootReal(session, root);
          const existing = await session.stat(path);
          if (!existing) throw new Error(`远端文件不存在：${path}`);
          if (existing.isDirectory) throw new Error(`远端路径是目录，不是文件：${path}`);
          if (existing.size > MAX_FILE_BYTES) {
            throw new Error(`远端文件超过 ${MAX_FILE_BYTES} 字节，请改用更小的改动或远端专用命令`);
          }
          await assertRealInsideRoot(session, rootReal, path);

          const original = await session.readText(path, { startLine: 1, limit: Number.MAX_SAFE_INTEGER, maxBytes: MAX_FILE_BYTES });
          if (original.truncated) throw new Error(`远端文件读取被截断，无法安全编辑：${path}`);

          const occurrences = countOccurrences(original.text, input.oldText);
          if (occurrences === 0) {
            return { kind: 'missing' as const };
          }
          if (occurrences > 1 && !input.replaceAll) {
            return { kind: 'ambiguous' as const, occurrences };
          }
          const updated = input.replaceAll
            ? original.text.split(input.oldText).join(input.newText)
            : original.text.replace(input.oldText, input.newText);
          if (updated === original.text) {
            return { kind: 'unchanged' as const };
          }
          await session.writeText(path, updated);
          return { kind: 'changed' as const, original: original.text, updated, occurrences };
        });

        if (outcome.kind === 'missing') {
          return toolError('SSH_PATH_MISSING', 'oldText 在远端文件中不存在。请先 ssh_read_file 确认原文（注意缩进与换行），再重试。');
        }
        if (outcome.kind === 'ambiguous') {
          return toolError('TOOL_FAILED', `oldText 在远端文件中出现 ${outcome.occurrences} 次。请提供更长的上下文使其唯一，或设置 replaceAll=true。`);
        }
        if (outcome.kind === 'unchanged') {
          return toolOk(`新旧内容相同，未修改远端文件 ${path}`, { host: input.host, path, changed: false, replacements: 0 });
        }

        const diff = createUnifiedDiff(outcome.original, outcome.updated, path);
        return toolOk(
          `已修改远端 ${path}：+${diff.stat.added} -${diff.stat.removed} 行` +
            (input.replaceAll && outcome.occurrences > 1 ? `（${outcome.occurrences} 处）` : ''),
          {
            host: input.host,
            path,
            changed: true,
            replacements: input.replaceAll ? outcome.occurrences : 1,
            added: diff.stat.added,
            removed: diff.stat.removed,
            diff: diff.patch,
          },
          diff.patch.length > MAX_OUTPUT_BYTES,
        );
      } catch (err) {
        return errorToOutcome(err);
      }
    },
  };
}
