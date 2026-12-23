/**
 * 多语言 Verification Provider 单测：只做文件探测与假 dispatcher，不真实执行测试命令。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { VerificationConfig } from '../src/config/verification.js';
import type { ForgeRuntime } from '../src/runtime/create-runtime.js';
import { assessGateRepair } from '../src/task-run/gate-repair.js';
import { ProductionQualityGate } from '../src/task-run/production-quality-gate.js';
import { resolveVerificationStages } from '../src/task-run/verification-provider.js';

const dirs: string[] = [];

function workspace(files: Record<string, string> = {}): string {
  const dir = mkdtempSync(join(tmpdir(), 'forgex-vp-'));
  dirs.push(dir);
  for (const [relative, content] of Object.entries(files)) {
    const full = join(dir, relative);
    mkdirSync(dirname(full), { recursive: true });
    writeFileSync(full, content, 'utf8');
  }
  return dir;
}

afterEach(() => {
  while (dirs.length > 0) rmSync(dirs.pop() as string, { recursive: true, force: true });
});

const win = process.platform === 'win32';
const nodeProgram = (base: string): string => (win ? `${base}.cmd` : base);

interface ExecCall { program: string; args: string[]; cwd: string }

function fakeRuntime(
  respond: (call: ExecCall) => unknown = () => ({ ok: true, data: { code: 0 }, executionState: 'completed' }),
): { runtime: ForgeRuntime; calls: ExecCall[] } {
  const calls: ExecCall[] = [];
  const runtime = {
    agent: {
      sessionId: 'test-session',
      dispatcher: {
        execute: async (call: { function: { arguments: string } }) => {
          const parsed = JSON.parse(call.function.arguments) as ExecCall;
          calls.push(parsed);
          return respond(parsed);
        },
      },
    },
  } as unknown as ForgeRuntime;
  return { runtime, calls };
}

const runGate = (runtime: ForgeRuntime, cwd: string, config?: VerificationConfig) =>
  new ProductionQualityGate(runtime, config).run({
    cwd,
    sessionId: 'test-session',
    signal: new AbortController().signal,
  });

describe('ProductionQualityGate dispatcher', () => {
  it('优先使用 gateDispatcher（门禁专用、可非沙箱），不回落到模型侧调度器', async () => {
    const dir = workspace({
      'package.json': JSON.stringify({ scripts: { test: 'vitest run' } }),
      'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    });
    const { runtime, calls } = fakeRuntime();
    let gateCalls = 0;
    Object.assign(runtime, {
      gateDispatcher: {
        execute: async () => {
          gateCalls += 1;
          return { ok: true, data: { code: 0, stdout: '' }, executionState: 'completed' };
        },
      },
    });

    const result = await runGate(runtime, dir);

    expect(gateCalls).toBe(1);
    expect(calls).toHaveLength(0);
    expect(result.verdict).toBe('passed');
  });
});

describe('resolveVerificationStages', () => {
  it('Node.js：有 pnpm-lock 时使用 pnpm，并发现 test/typecheck/build 三个脚本', () => {
    const cwd = workspace({
      'package.json': JSON.stringify({ scripts: { test: 'vitest run', typecheck: 'tsc --noEmit', build: 'tsc' } }),
      'pnpm-lock.yaml': 'lockfileVersion: 9.0\n',
    });
    const stages = resolveVerificationStages(cwd);
    expect(stages.map((s) => s.name)).toEqual(['tests', 'typecheck', 'build']);
    expect(stages[0]?.command).toBe(`${nodeProgram('pnpm')} run test`);
    expect(stages[1]?.command).toBe(`${nodeProgram('pnpm')} run typecheck`);
    expect(stages[2]?.command).toBe(`${nodeProgram('pnpm')} run build`);
  });

  it('Node.js：无 pnpm-lock 时回退 npm，脚本别名也能命中', () => {
    const cwd = workspace({
      'package.json': JSON.stringify({ scripts: { 'test:ci': 'jest', tsc: 'tsc', compile: 'babel src' } }),
    });
    const stages = resolveVerificationStages(cwd);
    expect(stages.map((s) => s.command)).toEqual([
      `${nodeProgram('npm')} run test:ci`,
      `${nodeProgram('npm')} run tsc`,
      `${nodeProgram('npm')} run compile`,
    ]);
  });

  it('Python：pytest 为测试入口，mypy/ruff 仅在配置存在时启用', () => {
    const cwd = workspace({
      'pyproject.toml': '[tool.mypy]\nstrict = true\n',
      'test_auth.py': 'def test_ok(): pass\n',
    });
    const stages = resolveVerificationStages(cwd);
    expect(stages[0]?.command).toBe('pytest');
    expect(stages[1]?.command).toBe('mypy .');
    expect(stages[2]?.note).toContain('未检测到可运行的 build');

    const ruffDir = workspace({ 'ruff.toml': 'line-length = 100\n', 'app.py': 'x = 1\n' });
    expect(resolveVerificationStages(ruffDir)[1]?.command).toBe('ruff check .');
  });

  it('Rust：cargo test 与 cargo check', () => {
    const cwd = workspace({ 'Cargo.toml': '[package]\nname = "demo"\n' });
    const stages = resolveVerificationStages(cwd);
    expect(stages[0]?.command).toBe('cargo test');
    expect(stages[1]?.command).toBe('cargo check');
    expect(stages[2]?.note).toBeDefined();
  });

  it('Go：go test ./... 与 go vet ./...', () => {
    const cwd = workspace({ 'go.mod': 'module example.com/demo\n' });
    const stages = resolveVerificationStages(cwd);
    expect(stages[0]?.command).toBe('go test ./...');
    expect(stages[1]?.command).toBe('go vet ./...');
  });

  it('Java：Maven 与 Gradle wrapper', () => {
    const maven = workspace({ 'pom.xml': '<project></project>' });
    expect(resolveVerificationStages(maven)[0]?.command).toBe(`${win ? 'mvn.cmd' : 'mvn'} test`);

    const gradle = workspace({
      'build.gradle': 'plugins { id "java" }\n',
      [win ? 'gradlew.bat' : 'gradlew']: 'wrapper\n',
    });
    expect(resolveVerificationStages(gradle)[0]?.command).toBe(`${win ? join(gradle, 'gradlew.bat') : './gradlew'} test`);
  });

  it('Docker 与 Kubernetes 用配置校验命令填 build 阶段且不产生测试命令', () => {
    const docker = workspace({ Dockerfile: 'FROM scratch\n' });
    const dockerStages = resolveVerificationStages(docker);
    expect(dockerStages[2]?.command).toBe('docker compose config');
    expect(dockerStages[0]?.note).toBeDefined();

    const k8s = workspace({
      'k8s/deploy.yaml': 'apiVersion: apps/v1\nkind: Deployment\nmetadata:\n  name: demo\n',
    });
    const k8sStages = resolveVerificationStages(k8s);
    expect(k8sStages[2]?.command).toBe('kubectl create --dry-run=client -o yaml -f k8s/deploy.yaml');
  });

  it('自定义命令按阶段名覆盖自动命令，也可新增自定义阶段', () => {
    const cwd = workspace({ 'Cargo.toml': '[package]\nname = "demo"\n' });
    const config: VerificationConfig = {
      auto: true,
      commands: [
        { name: 'tests', program: 'python', args: ['-m', 'pytest', '-q'] },
        { name: 'audit', program: 'npm', args: ['audit'] },
      ],
    };
    const stages = resolveVerificationStages(cwd, config);
    expect(stages.find((s) => s.name === 'tests')?.command).toBe('python -m pytest -q');
    expect(stages.find((s) => s.name === 'tests')?.source).toBe('config');
    expect(stages.find((s) => s.name === 'tests' && s.command.includes('cargo'))).toBeUndefined();
    expect(stages.find((s) => s.name === 'typecheck')?.command).toBe('cargo check');
    expect(stages.find((s) => s.name === 'audit')?.command).toBe('npm audit');
  });

  it('auto=false 时只运行自定义命令', () => {
    const cwd = workspace({ 'Cargo.toml': '[package]\nname = "demo"\n' });
    const stages = resolveVerificationStages(cwd, {
      auto: false,
      commands: [{ name: 'tests', program: 'pytest', args: ['-q'] }],
    });
    expect(stages).toHaveLength(1);
    expect(stages[0]?.command).toBe('pytest -q');
    expect(stages[0]?.note).toBeUndefined();
  });
});

describe('ProductionQualityGate 与 Provider 集成', () => {
  it('Rust 项目命令全部通过时 verdict=passed，并保持 stages/run_count 语义', async () => {
    const cwd = workspace({ 'Cargo.toml': '[package]\nname = "demo"\n' });
    const { runtime, calls } = fakeRuntime();
    const result = await runGate(runtime, cwd);
    expect(result.verdict).toBe('passed');
    expect(result.run_count).toBe(2);
    expect(result.total_count).toBe(3);
    expect(result.stages.map((s) => s.name)).toEqual(['tests', 'typecheck', 'build']);
    expect(result.stages[0]?.command).toBe('cargo test');
    expect(result.stages[2]?.note).toContain('未检测到可运行的 build');
    expect(calls.map((c) => c.program)).toEqual(['cargo', 'cargo']);
    expect(calls[0]?.args).toEqual(['test']);
  });

  it('没有任何可探测项目时 verdict=unverified，不执行命令', async () => {
    const cwd = workspace();
    const { runtime, calls } = fakeRuntime();
    const result = await runGate(runtime, cwd);
    expect(result.verdict).toBe('unverified');
    expect(result.run_count).toBe(0);
    expect(result.stages).toHaveLength(3);
    expect(result.stages.every((s) => s.note !== undefined)).toBe(true);
    expect(calls).toHaveLength(0);
  });

  it('测试失败时 verdict=failed，失败证据仍可供 --repair 使用', async () => {
    const cwd = workspace({ 'Cargo.toml': '[package]\nname = "demo"\n' });
    const { runtime } = fakeRuntime(() => ({
      ok: true,
      data: { code: 1, stdout: 'FAILED src/auth.rs\nassertion failed' },
      executionState: 'completed',
    }));
    const result = await runGate(runtime, cwd);
    expect(result.verdict).toBe('failed');
    expect(result.stages[0]?.failure_summary).toContain('FAILED src/auth.rs');
    const decision = assessGateRepair(result, { enabled: true });
    expect(decision.eligible).toBe(true);
    expect(decision.failedStages.map((s) => s.name)).toEqual(['tests', 'typecheck']);
  });

  it('stdout 为空时失败摘要回退到 stderr（沙箱/启动阶段崩溃只剩 stderr）', async () => {
    const cwd = workspace({ 'Cargo.toml': '[package]\nname = "demo"\n' });
    const { runtime } = fakeRuntime(() => ({
      ok: true,
      data: {
        code: 1,
        stdout: '',
        stderr: [
          '#< CLIXML',
          "Error: EPERM: operation not permitted, lstat 'C:\\Users\\demo\\AppData'",
          '    at Object.realpathSync (node:fs)',
          'Node.js v22.19.0',
          '<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">',
        ].join('\r\n'),
      },
      executionState: 'completed',
    }));
    const result = await runGate(runtime, cwd);
    expect(result.verdict).toBe('failed');
    expect(result.stages[0]?.failure_summary).toContain('EPERM');
    // CLIXML 序列化噪音不应占满摘要
    expect(result.stages[0]?.failure_summary).not.toContain('<Objs');
  });

  it('自定义验收命令无论项目类型都会执行，program/args 原样传给 dispatcher', async () => {
    const cwd = workspace();
    const { runtime, calls } = fakeRuntime();
    const result = await runGate(runtime, cwd, {
      auto: false,
      commands: [{ name: 'tests', program: 'python', args: ['-m', 'pytest', '-q'] }],
    });
    expect(result.verdict).toBe('passed');
    expect(result.stages).toHaveLength(1);
    expect(calls[0]?.program).toBe('python');
    expect(calls[0]?.args).toEqual(['-m', 'pytest', '-q']);
    expect(calls[0]?.cwd).toBe(cwd);
  });

  it('拒绝/超时等执行状态与错误码仍被透传，修复闭环不会误判', async () => {
    const cwd = workspace({ 'Cargo.toml': '[package]\nname = "demo"\n' });
    const { runtime } = fakeRuntime(() => ({
      ok: false,
      error: { code: 'POLICY_DENIED', message: '执行被策略拒绝' },
      executionState: 'completed',
    }));
    const result = await runGate(runtime, cwd);
    expect(result.verdict).toBe('failed');
    expect(result.stages[0]?.errorCode).toBe('POLICY_DENIED');
    expect(result.stages[0]?.failure_summary).toContain('执行被策略拒绝');
    expect(assessGateRepair(result, { enabled: true }).eligible).toBe(false);
  });
});

describe('ProductionQualityGate uncertain outcomes', () => {
  it.each(['outcome_unknown', 'timed_out', 'cancelled'] as const)('rejects exit zero with %s state and stops remaining checks', async (executionState) => {
    const cwd = workspace({ 'Cargo.toml': '[package]\nname = "demo"\n' });
    const { runtime, calls } = fakeRuntime(() => ({ ok: true, data: { code: 0 }, executionState }));
    const result = await runGate(runtime, cwd);
    expect(result.verdict).toBe('failed');
    expect(result.stages[0]?.passed).toBe(false);
    expect(result.stages[0]?.executionState).toBe(executionState);
    expect(calls).toHaveLength(1);
    expect(assessGateRepair(result, { enabled: true }).eligible).toBe(false);
  });
});
