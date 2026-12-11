import { existsSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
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

  const helperPath = fileURLToPath(new URL('./windows-srt-helper.js', import.meta.url));
  if (!existsSync(helperPath)) {
    throw new ForgeError('SANDBOX_UNAVAILABLE', `Windows SRT helper is missing: ${helperPath}`);
  }

  const launch = resolveLaunch(spec.program, spec.args);
  const request = {
    workspaceRoot,
    protectedPaths,
    launch: {
      command: launch.command,
      args: launch.args,
      cwd: spec.cwd ?? workspaceRoot,
      env: commandEnv,
      windowsVerbatimArguments: launch.windowsVerbatimArguments,
    },
  };
  const helperEnv: Record<string, string> = {};
  for (const key of ['PATH', 'SystemRoot', 'WINDIR', 'TEMP', 'TMP', 'ComSpec', 'COMSPEC', 'USERPROFILE', 'APPDATA', 'LOCALAPPDATA', 'SRT_DEBUG']) {
    const value = process.env[key];
    if (value !== undefined) helperEnv[key] = value;
  }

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
