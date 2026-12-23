/**
 * Project Detector + Verification Provider（P2：质量门禁语言支持有限）。
 *
 * 旧门禁只扫描 package.json 的 scripts。这里按项目标记文件探测技术栈，
 * 为 tests / typecheck / build 三个阶段各选出一条可执行命令：
 *   - Node.js / TypeScript：package.json scripts（pnpm / npm）
 *   - Python：pytest（+ 配置存在时的 mypy / ruff）
 *   - Rust：cargo test / cargo check
 *   - Go：go test ./... / go vet ./...
 *   - Java：mvn test（pom.xml）或 gradle test（含 gradlew wrapper）
 *   - Docker：docker compose config（配置校验）
 *   - Kubernetes：kubectl create --dry-run=client（清单校验，无副作用）
 *
 * 同一阶段被多个技术栈命中时，按上面的探测器顺序取第一个；
 * 配置中的自定义命令按阶段名覆盖同名自动命令，auto=false 可完全接管。
 * 命令一律以 program + args 数组返回，由门禁走 ToolDispatcher（无 shell 拼接）。
 */
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';
/** Host-independent subset of the verification configuration. */
export interface VerificationDiscoveryConfig {
  auto?: boolean;
  commands?: readonly { name: string; program: string; args: string[] }[];
}

export type VerificationStageName = 'tests' | 'typecheck' | 'build';

export interface VerificationStage {
  /** 阶段名；tests / typecheck / build 为内置阶段，自定义命令可引入其他名字 */
  name: string;
  /** 人类可读的 program + args */
  command: string;
  /** 未检测到命令时为 undefined，此时门禁只记录 note 不执行 */
  program?: string;
  args?: string[];
  note?: string;
  source?: 'auto' | 'config';
}

interface StageCommand {
  program: string;
  args: string[];
}

type Detection = Partial<Record<VerificationStageName, StageCommand>>;

const STAGE_ORDER: readonly VerificationStageName[] = ['tests', 'typecheck', 'build'];
const DETECTED_STACKS = 'package.json / pytest / cargo / go / maven / gradle / docker / k8s';

const isWin32 = (): boolean => process.platform === 'win32';

function readText(filePath: string): string | undefined {
  try {
    return readFileSync(filePath, 'utf8');
  } catch {
    return undefined;
  }
}

function hasAny(cwd: string, files: readonly string[]): boolean {
  return files.some((file) => existsSync(join(cwd, file)));
}

function safeReaddir(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}

function toCommand(program: string, args: readonly string[]): string {
  return [program, ...args].join(' ');
}

/** Node.js / TypeScript：沿用原有 package.json scripts 规则 */
function detectNode(cwd: string): Detection | undefined {
  const text = readText(join(cwd, 'package.json'));
  if (text === undefined) return undefined;
  let pkg: Record<string, unknown>;
  try {
    pkg = JSON.parse(text) as Record<string, unknown>;
  } catch {
    return undefined;
  }
  const scripts = pkg.scripts;
  if (!scripts || typeof scripts !== 'object' || Array.isArray(scripts)) return undefined;

  const hasPnpm = existsSync(join(cwd, 'pnpm-lock.yaml'));
  const baseProgram = hasPnpm ? 'pnpm' : 'npm';
  // Windows 必须用 .cmd 后缀（PowerShell 执行策略 + 无 shim fallback）
  const program = isWin32() ? `${baseProgram}.cmd` : baseProgram;
  const result: Detection = {};
  const pick = (stage: VerificationStageName, names: readonly string[]): void => {
    const script = names.find((name) => typeof (scripts as Record<string, unknown>)[name] === 'string');
    if (script) result[stage] = { program, args: ['run', script] };
  };
  pick('tests', ['test', 'test:ci', 'vitest']);
  pick('typecheck', ['typecheck', 'tsc', 'check-types']);
  pick('build', ['build', 'compile']);
  return result;
}

/** Python：pytest 作为测试入口；mypy / ruff 仅在配置存在时启用，避免误报 */
function detectPython(cwd: string): Detection | undefined {
  const pyproject = readText(join(cwd, 'pyproject.toml')) ?? '';
  const hasPython = hasAny(cwd, [
    'pyproject.toml', 'pytest.ini', 'setup.cfg', 'tox.ini',
    'requirements.txt', 'requirements-dev.txt', 'mypy.ini', '.mypy.ini', 'ruff.toml', '.ruff.toml',
  ]) || safeReaddir(cwd).some((entry) => entry.endsWith('.py'));
  if (!hasPython) return undefined;

  const result: Detection = { tests: { program: 'pytest', args: [] } };
  const hasMypy = hasAny(cwd, ['mypy.ini', '.mypy.ini']) || pyproject.includes('[tool.mypy');
  const hasRuff = hasAny(cwd, ['ruff.toml', '.ruff.toml']) || pyproject.includes('[tool.ruff');
  if (hasMypy) result.typecheck = { program: 'mypy', args: ['.'] };
  else if (hasRuff) result.typecheck = { program: 'ruff', args: ['check', '.'] };
  return result;
}

function detectRust(cwd: string): Detection | undefined {
  if (!existsSync(join(cwd, 'Cargo.toml'))) return undefined;
  return {
    tests: { program: 'cargo', args: ['test'] },
    typecheck: { program: 'cargo', args: ['check'] },
  };
}

function detectGo(cwd: string): Detection | undefined {
  if (!existsSync(join(cwd, 'go.mod'))) return undefined;
  return {
    tests: { program: 'go', args: ['test', './...'] },
    typecheck: { program: 'go', args: ['vet', './...'] },
  };
}

function detectMaven(cwd: string): Detection | undefined {
  if (!existsSync(join(cwd, 'pom.xml'))) return undefined;
  return { tests: { program: isWin32() ? 'mvn.cmd' : 'mvn', args: ['test'] } };
}

function detectGradle(cwd: string): Detection | undefined {
  if (!hasAny(cwd, ['build.gradle', 'build.gradle.kts', 'settings.gradle', 'settings.gradle.kts'])) return undefined;
  const wrapperName = (isWin32() ? ['gradlew.bat', 'gradlew.cmd'] : ['gradlew'])
    .find((name) => existsSync(join(cwd, name)));
  // Windows shims need an absolute path: resolving a bare name via PATH can miss the project wrapper.
  const program = wrapperName
    ? (isWin32() ? resolve(cwd, wrapperName) : './gradlew')
    : isWin32() ? 'gradle.bat' : 'gradle';
  return { tests: { program, args: ['test'] } };
}

function detectDocker(cwd: string): Detection | undefined {
  if (!hasAny(cwd, ['Dockerfile', 'docker-compose.yml', 'docker-compose.yaml', 'compose.yml', 'compose.yaml'])) return undefined;
  return { build: { program: 'docker', args: ['compose', 'config'] } };
}

/** Kubernetes 清单：只做 client-side dry-run 校验，不会向集群写入 */
function detectKubernetes(cwd: string): Detection | undefined {
  for (const dir of [cwd, join(cwd, 'k8s'), join(cwd, 'kubernetes')]) {
    for (const entry of safeReaddir(dir)) {
      if (!/\.ya?ml$/i.test(entry)) continue;
      const filePath = join(dir, entry);
      const text = readText(filePath);
      if (!text || !/^\s*apiVersion:/m.test(text) || !/^\s*kind:/m.test(text)) continue;
      const manifest = relative(cwd, filePath).split('\\').join('/');
      return { build: { program: 'kubectl', args: ['create', '--dry-run=client', '-o', 'yaml', '-f', manifest] } };
    }
  }
  return undefined;
}

const DETECTORS: readonly ((cwd: string) => Detection | undefined)[] = [
  detectNode,
  detectPython,
  detectRust,
  detectGo,
  detectMaven,
  detectGradle,
  detectDocker,
  detectKubernetes,
];

/**
 * 解析出门禁要执行的阶段列表。
 * 未探测到命令的内置阶段仍会返回（带 note），以保持 stages / total_count 语义。
 */
export function resolveVerificationStages(cwd: string, config?: VerificationDiscoveryConfig): VerificationStage[] {
  const discovered: Detection = {};
  for (const detector of DETECTORS) {
    const detection = detector(cwd);
    if (!detection) continue;
    for (const stage of STAGE_ORDER) {
      if (detection[stage] && !discovered[stage]) discovered[stage] = detection[stage];
    }
  }

  const stages: VerificationStage[] = config?.auto === false ? [] : STAGE_ORDER.map((name) => {
    const command = discovered[name];
    return command
      ? { name, command: toCommand(command.program, command.args), program: command.program, args: command.args, source: 'auto' }
      : {
          name,
          command: '',
          note: `未检测到可运行的 ${name} 命令（已探测 ${DETECTED_STACKS}）`,
          source: 'auto',
        };
  });

  for (const custom of config?.commands ?? []) {
    const stage: VerificationStage = {
      name: custom.name,
      command: toCommand(custom.program, custom.args),
      program: custom.program,
      args: custom.args,
      source: 'config',
    };
    const index = stages.findIndex((candidate) => candidate.name === custom.name);
    if (index >= 0) stages[index] = stage;
    else stages.push(stage);
  }

  return stages;
}
