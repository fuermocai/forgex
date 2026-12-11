import { randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import { SandboxManager } from '@anthropic-ai/sandbox-runtime';
import { buildPowerShellLaunchCommand, buildWindowsSrtConfig, type WindowsSrtRequest } from './windows-srt-policy.js';

async function main(): Promise<number> {
  const encodedRequest = process.argv[2];
  if (!encodedRequest) throw new Error('Missing Windows SRT request');

  const request = JSON.parse(Buffer.from(encodedRequest, 'base64').toString('utf8')) as WindowsSrtRequest;
  const commandId = randomBytes(18).toString('base64url');
  const abortController = new AbortController();
  let child: ReturnType<typeof spawn> | undefined;
  let initialized = false;
  let receivedSignal = false;
  const abort = () => {
    receivedSignal = true;
    abortController.abort();
    child?.kill();
  };
  process.once('SIGINT', abort);
  process.once('SIGTERM', abort);

  try {
    await SandboxManager.initialize(buildWindowsSrtConfig(request.workspaceRoot, request.protectedPaths));
    initialized = true;

    const wrapped = await SandboxManager.wrapWithSandboxArgv(
      buildPowerShellLaunchCommand(request.launch),
      'powershell',
      undefined,
      abortController.signal,
      request.launch.cwd,
      { commandId },
    );

    const env = Object.fromEntries(
      Object.entries({ ...process.env, ...wrapped.env }).filter((entry): entry is [string, string] => entry[1] !== undefined),
    );
    const [program, ...args] = wrapped.argv;
    if (!program) throw new Error('Sandbox Runtime returned an empty command');
    const exitCode = await new Promise<number>((resolve, reject) => {
      const processChild = spawn(program, args, {
        cwd: request.launch.cwd,
        env,
        shell: false,
        windowsHide: true,
        stdio: 'inherit',
      });
      child = processChild;
      processChild.once('error', reject);
      processChild.once('close', (code) => resolve(code ?? 1));
    });
    return receivedSignal ? 130 : exitCode;
  } finally {
    process.removeListener('SIGINT', abort);
    process.removeListener('SIGTERM', abort);
    if (initialized) {
      SandboxManager.cleanupAfterCommand();
      await SandboxManager.reset();
    }
  }
}

main().then(
  (code) => {
    process.exitCode = code;
  },
  (error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    process.stderr.write(`Windows SRT sandbox failed closed: ${message}\n`);
    process.exitCode = 1;
  },
);
