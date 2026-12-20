import { existsSync, mkdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { join, win32 } from 'node:path';
import { OsSandboxProvider } from '@forgex/sandbox';
import { resolveExecutorBinary, resolveLaunch, runViaExecutor, type ProcessResult, type ProcessSpec } from '@forgex/tools';
import type { PolicySettings } from '@forgex/shared';
import { ForgeError } from '@forgex/shared';
import { isWindowsSrtBackend, type WindowsSandboxBackend } from './sandbox-backend.js';

/** Create a fail-closed OS sandbox runner scoped to one workspace. */
export function createIsolatedCommandExecutor(
  workspaceRoot: string,
  protectedPaths: PolicySettings['protectedPaths'] = [],
  windowsBackend: WindowsSandboxBackend = 'srt',
): (spec: ProcessSpec, signal?: AbortSignal) => Promise<ProcessResult> {
  const sandbox = new OsSandboxProvider({ workspaceRoot, allowedCwdRoots: [workspaceRoot], protectedPaths });
  return async (spec, signal) => {
    const env = Object.fromEntries(Object.entries(spec.env ?? {}).filter((entry): entry is [string, string] => entry[1] !== undefined));
    if (isWindowsSrtBackend(process.platform, windowsBackend)) {
      return executeWindowsSrt(workspaceRoot, protectedPaths, spec, signal, env);
    }
    const result = await sandbox.execUntrusted({
      program: spec.program,
      args: [...spec.args],
      cwd: spec.cwd ?? workspaceRoot,
      env,
      timeoutMs: spec.timeoutMs,
      maxOutputBytes: spec.maxOutputBytes,
    }, {
      workDir: workspaceRoot,
      allowNetwork: false,
      signal,
      timeoutMs: spec.timeoutMs,
      maxOutputBytes: spec.maxOutputBytes,
    });
    return {
      code: result.code,
      signal: null,
      stdout: result.stdout,
      stderr: result.stderr,
      truncated: result.truncated,
      timedOut: result.timedOut,
      aborted: signal?.aborted ?? false,
      durationMs: result.durationMs,
    };
  };
}

async function executeWindowsSrt(
  workspaceRoot: string,
  protectedPaths: PolicySettings['protectedPaths'],
  spec: ProcessSpec,
  signal: AbortSignal | undefined,
  commandEnv: Record<string, string>,
): Promise<ProcessResult> {
  const executorBinary = resolveExecutorBinary(workspaceRoot);
  if (!executorBinary) {
    throw new ForgeError('SANDBOX_UNAVAILABLE', 'Windows SRT requires the ForgeX Rust Executor; refusing to run without process and resource controls');
  }

  const helper = resolveWindowsSrtHelperPath();
  if (!helper) {
    throw new ForgeError(
      'SANDBOX_UNAVAILABLE',
      `Windows SRT helper is missing; looked in: ${windowsSrtHelperCandidates().join(', ')}`,
    );
  }
  const helperPath = helper;

  const launch = resolveLaunch(spec.program, spec.args);
  const request = {
    workspaceRoot,
    protectedPaths,
    launch: {
      command: launch.command,
      args: launch.args,
      cwd: spec.cwd ?? workspaceRoot,
      env: withPackageManagerSandboxEnv(workspaceRoot, spec.program, commandEnv),
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
    },
  };
  const helperEnv: Record<string, string> = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'ComSpec', 'COMSPEC', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SRT_DEBUG', 'FORGEX_SRT_WIN_EXE']) {
    const value = process.env[key];
    if (value !== undefined) helperEnv[key] = value;
  }
  // 桌面端 process.execPath 是 Electron 可执行文件：以 Node 模式启动 helper，
  // 避免被当成 Electron 应用入口加载（单实例锁/窗口初始化流程）。
  if (process.versions.electron) helperEnv.ELECTRON_RUN_AS_NODE = '1';

  const result = await runViaExecutor(
    executorBinary,
    {
      program: process.execPath,
      args: [helperPath, Buffer.from(JSON.stringify(request), 'utf8').toString('base64')],
      cwd: workspaceRoot,
      env: helperEnv,
      timeoutMs: spec.timeoutMs ?? 30_000,
      maxOutputBytes: spec.maxOutputBytes ?? 256 * 1024,
      allowedCwdRoots: [workspaceRoot],
      auditTag: 'sandbox-srt-windows',
    },
    signal,
  );
  if (result.spawnError) {
    throw new ForgeError('SANDBOX_CREATE_FAILED', `Failed to start the Windows SRT helper: ${result.spawnError}`);
  }

  return {
    code: result.code,
    signal: null,
    stdout: result.stdout,
    stderr: result.stderr,
    truncated: result.truncated,
    timedOut: result.timedOut,
    aborted: signal?.aborted ?? false,
    durationMs: result.durationMs,
  };
}

/** 返回按优先级排列的 Windows SRT helper 候选路径。 */
function windowsSrtHelperCandidates(): string[] {
  const candidates = [fileURLToPath(new URL('./windows-srt-helper.js', import.meta.url))];
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  if (resourcesPath) candidates.push(join(resourcesPath, 'srt-runtime', 'windows-srt-helper.js'));
  candidates.push(fileURLToPath(new URL('../srt-runtime/windows-srt-helper.js', import.meta.url)));
  return candidates;
}

/**
 * 定位 Windows SRT helper：
 * - CLI dist / npm 包：与主模块同目录的 windows-srt-helper.js；
 * - 打包桌面端：extraResources 放到 resources/srt-runtime（asar 外，可直接执行）；
 * - electron-vite 开发/构建产物：out/main/../srt-runtime。
 */
function resolveWindowsSrtHelperPath(): string | null {
  return windowsSrtHelperCandidates().find((candidate) => existsSync(candidate)) ?? null;
}

/** 会读取临时目录的包管理器（pnpm/npm/yarn 及其 Windows shim）。 */
const PACKAGE_MANAGER_PROGRAM = /^(?:pnpm|npm|yarn)(?:\.cmd|\.bat)?$/i;

/**
 * 为沙箱内的包管理器补齐运行环境。
 *
 * 1) TEMP/TMP 重定向到工作区：
 *    pnpm 启动时会对 os.tmpdir() 做 realpathSync；Windows SRT 沙箱不允许读取
 *    %USERPROFILE%\AppData，而 TEMP 默认指向 %LOCALAPPDATA%\Temp，于是 pnpm 在
 *    产出任何 stdout 之前就以 EPERM 崩溃（退出码 1），门禁只能看到空输出。
 *    工作区本身是 allowWrite，把临时目录放进去后启动路径不再触碰用户目录。
 *    目录放在 node_modules 下：已被 .gitignore 忽略，不会污染 git status 或触发
 *    脏工作区检查。
 *
 * 2) 关闭 pnpm 的 verify-deps-before-run：
 *    沙箱内读不到 ~/.npmrc（其中可能含 registry token，不能放行），pnpm 会据此
 *    判定依赖目录需要重建并尝试 pnpm install；沙箱网络被禁且无 TTY，必然中止。
 *    关掉预检查后直接按现有 node_modules 执行脚本——这才是门禁需要的语义。
 *    注意：pnpm 只读取 pnpm_config_* 前缀（不是 npm_config_*）。
 *
 * 仅对包管理器生效，其他命令保持原环境。
 */
function withPackageManagerSandboxEnv(
  workspaceRoot: string,
  program: string,
  env: Record<string, string>,
): Record<string, string> {
  if (!PACKAGE_MANAGER_PROGRAM.test(win32.basename(program))) return env;
  const tempDir = join(workspaceRoot, 'node_modules', '.forgex-sandbox-tmp');
  try {
    mkdirSync(tempDir, { recursive: true });
  } catch {
    // 创建失败时仍保留其余环境修正，让沙箱报出真实错误
    return { ...env, pnpm_config_verify_deps_before_run: 'false' };
  }
  return { ...env, TEMP: tempDir, TMP: tempDir, pnpm_config_verify_deps_before_run: 'false' };
}
