import { VENDORED_SRT_WIN_EXE, type SandboxRuntimeConfig } from '@anthropic-ai/sandbox-runtime';
import { existsSync } from 'node:fs';
import { win32 } from 'node:path';
import { fileURLToPath } from 'node:url';

const SRT_WIN_ARCH_DIRECTORIES: Readonly<Record<string, string>> = { x64: 'x64', arm64: 'arm64' };

/**
 * 选择 srt-win.exe 的位置。
 *
 * - 显式覆盖：FORGEX_SRT_WIN_EXE（测试或自定义部署）；
 * - 与 helper 同目录：桌面端把 windows-srt-helper.js 打成单文件并把 srt-win 放在同级
 *   `srt-win/<arch>/srt-win.exe`（resources/srt-runtime 在 asar 外，可直接执行）；
 * - 否则回退到 @anthropic-ai/sandbox-runtime 随包的 VENDORED_SRT_WIN_EXE（CLI / npm 布局）。
 */
export function resolveWindowsSrtWinExe(
  moduleUrl: string = import.meta.url,
  env: NodeJS.ProcessEnv = process.env,
  arch: string = process.arch,
  exists: (candidate: string) => boolean = existsSync,
): string {
  const override = env.FORGEX_SRT_WIN_EXE;
  if (override) return override;
  const archDirectory = SRT_WIN_ARCH_DIRECTORIES[arch] ?? arch;
  const bundled = fileURLToPath(new URL(`./srt-win/${archDirectory}/srt-win.exe`, moduleUrl));
  if (exists(bundled)) return bundled;
  return VENDORED_SRT_WIN_EXE;
}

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
  // 只对“此刻存在”的字面路径打 deny ACL：SRT 给不存在的路径打 ACL 时会创建
  // 0 字节占位文件/目录（实测会在工作区生成 .env / .env.local / .ssh），既污染
  // 工作区（触发脏工作区检查），又让 vite 的 loadEnv 读到 .env 后因 denyRead
  // 抛 EPERM，导致测试阶段根本无法启动。通配符（含 *）保留，由 SRT 按 glob 匹配。
  const existsOrGlob = (path: string): boolean => path.includes('*') || existsSync(path);
  const denyRead = uniquePaths(secretPaths.filter(existsOrGlob));
  // node_modules 默认属于受保护路径（模型不能直接改依赖），但沙箱内执行构建/测试
  // 时 vite/vitest 必须往 node_modules 下写缓存（.vite-temp 等）；沙箱层禁止写会
  // 让 pnpm test 直接 EPERM。因此这里不放行对模型的文件编辑（PolicyEngine 仍拦），
  // 只放开命令执行路径的缓存写入。
  const workspaceNodeModules = win32.resolve(workspace, 'node_modules');
  const writableProtected = protectedAbsolute.filter(
    (path) => path.toLowerCase() !== workspaceNodeModules.toLowerCase(),
  );
  const denyWrite = uniquePaths([gitDirectory, envFile, ...writableProtected].filter(existsOrGlob));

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
    windows: { backend: 'srt-win', srtWin: { path: resolveWindowsSrtWinExe() } },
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
    // 启动失败必须 fail-closed：早期版本把 Start() 的异常与 ExitCode=null 都当成功
    // （PowerShell 里 `exit $null` 等于 exit 0），会让门禁把启动失败误判为命令成功。
    'try {',
    '  if (-not $process.Start()) { [Console]::Error.WriteLine("forgex-srt: failed to start command"); exit 1 }',
    '} catch {',
    '  [Console]::Error.WriteLine("forgex-srt: failed to start command: " + $_.Exception.Message)',
    '  exit 1',
    '}',
    '$stdoutStream = [Console]::OpenStandardOutput()',
    '$stderrStream = [Console]::OpenStandardError()',
    '$stdoutTask = $process.StandardOutput.BaseStream.CopyToAsync($stdoutStream)',
    '$stderrTask = $process.StandardError.BaseStream.CopyToAsync($stderrStream)',
    'try { $process.WaitForExit() } catch {',
    '  [Console]::Error.WriteLine("forgex-srt: failed while waiting for command: " + $_.Exception.Message)',
    '  exit 1',
    '}',
    '$null = $stdoutTask.GetAwaiter().GetResult()',
    '$null = $stderrTask.GetAwaiter().GetResult()',
    '$stdoutStream.Flush()',
    '$stderrStream.Flush()',
    '$exitCode = $process.ExitCode',
    'if ($null -eq $exitCode) { [Console]::Error.WriteLine("forgex-srt: command exit code unavailable"); exit 1 }',
    'exit [int]$exitCode',
  ].join('\n');

  const encodedScript = Buffer.from(script, 'utf16le').toString('base64');
  return `powershell.exe -NoProfile -NonInteractive -EncodedCommand ${encodedScript}`;
}
