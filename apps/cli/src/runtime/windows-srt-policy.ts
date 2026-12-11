import { VENDORED_SRT_WIN_EXE, type SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { win32 } from 'node:path';

/** Windows command line data passed to the SRT PowerShell bridge. */
export interface WindowsSrtLaunch {
  command: string;
  args: readonly string[];
  cwd: string;
  env: Readonly<Record<string, string>>;
  windowsVerbatimArguments: boolean;
}

/** JSON payload passed to the short-lived SRT helper process. */
export interface WindowsSrtRequest {
  workspaceRoot: string;
  protectedPaths: readonly string[];
  launch: WindowsSrtLaunch;
}

/** Builds a fail-closed SRT policy for one command and one workspace. */
export function buildWindowsSrtConfig(
  workspaceRoot: string,
  protectedPaths: readonly string[] = [],
): SandboxRuntimeConfig {
  const workspace = win32.resolve(workspaceRoot);
  const protectedAbsolute = protectedPaths.map((path) => win32.resolve(workspace, path));
  const gitDirectory = win32.resolve(workspace, '.git');
  const envFile = win32.resolve(workspace, '.env');
  const secretPaths = [
    envFile,
    win32.resolve(workspace, '.env.*'),
    win32.resolve(workspace, '.ssh'),
    win32.resolve(workspace, '.forgex'),
  ];
  const uniquePaths = (paths: readonly string[]) => [...new Map(paths.map((path) => [path.toLowerCase(), path])).values()];
  const denyRead = uniquePaths(secretPaths);
  const denyWrite = uniquePaths([gitDirectory, envFile, ...protectedAbsolute]);

  return {
    filesystem: {
      allowWrite: [workspace],
      denyRead,
      denyWrite,
    },
    network: {
      allowedDomains: [],
      deniedDomains: [],
      allowLocalBinding: false,
      strictAllowlist: true,
    },
    windows: { backend: 'srt-win', srtWin: { path: VENDORED_SRT_WIN_EXE } },
  };
}

/** Encodes a fixed PowerShell launcher so command data never enters shell syntax. */
export function buildPowerShellLaunchCommand(launch: WindowsSrtLaunch): string {
  const payload = Buffer.from(JSON.stringify(launch), 'utf8').toString('base64');
  const script = [
    `$spec = ConvertFrom-Json -InputObject ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${payload}')))`,
    'function Quote-WindowsArgument([string]$value) {',
    '  $builder = New-Object System.Text.StringBuilder',
    '  [void]$builder.Append([char]34)',
    '  $slashes = 0',
    '  foreach ($character in $value.ToCharArray()) {',
    '    if ($character -eq [char]92) { $slashes++; continue }',
    '    if ($character -eq [char]34) {',
    '      for ($index = 0; $index -lt (2 * $slashes + 1); $index++) { [void]$builder.Append([char]92) }',
    '      [void]$builder.Append([char]34)',
    '    } else {',
    '      for ($index = 0; $index -lt $slashes; $index++) { [void]$builder.Append([char]92) }',
    '      [void]$builder.Append($character)',
    '    }',
    '    $slashes = 0',
    '  }',
    '  for ($index = 0; $index -lt (2 * $slashes); $index++) { [void]$builder.Append([char]92) }',
    '  [void]$builder.Append([char]34)',
    '  return $builder.ToString()',
    '}',
    '$processInfo = New-Object System.Diagnostics.ProcessStartInfo',
    '$processInfo.FileName = $spec.command',
    '$processInfo.WorkingDirectory = $spec.cwd',
    '$processInfo.UseShellExecute = $false',
    '$processInfo.CreateNoWindow = $true',
    '$processInfo.RedirectStandardOutput = $true',
    '$processInfo.RedirectStandardError = $true',
    '$processInfo.EnvironmentVariables.Clear()',
    'if ($env:SystemRoot) { $processInfo.EnvironmentVariables["SystemRoot"] = $env:SystemRoot }',
    'if ($spec.env.PATH) { $processInfo.EnvironmentVariables["PATH"] = [string]$spec.env.PATH }',
    '$programName = [IO.Path]::GetFileName($spec.command)',
    'if ($spec.windowsVerbatimArguments -or $programName -ieq "cmd.exe") { $processInfo.Arguments = [string]::Join(" ", $spec.args) }',
    'else { $processInfo.Arguments = [string]::Join(" ", @($spec.args | ForEach-Object { Quote-WindowsArgument ([string]$_) })) }',
    'foreach ($entry in $spec.env.PSObject.Properties) { $processInfo.EnvironmentVariables[$entry.Name] = [string]$entry.Value }',
    '$process = New-Object System.Diagnostics.Process',
    '$process.StartInfo = $processInfo',
    'if (-not $process.Start()) { exit 1 }',
    '$stdoutStream = [Console]::OpenStandardOutput()',
    '$stderrStream = [Console]::OpenStandardError()',
    '$stdoutTask = $process.StandardOutput.BaseStream.CopyToAsync($stdoutStream)',
    '$stderrTask = $process.StandardError.BaseStream.CopyToAsync($stderrStream)',
    '$process.WaitForExit()',
    '$null = $stdoutTask.GetAwaiter().GetResult()',
    '$null = $stderrTask.GetAwaiter().GetResult()',
    '$stdoutStream.Flush()',
    '$stderrStream.Flush()',
    'exit $process.ExitCode',
  ].join('\n');

  const encodedScript = Buffer.from(script, 'utf16le').toString('base64');
  return `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encodedScript}`;
}
