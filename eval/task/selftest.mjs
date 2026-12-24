#!/usr/bin/env node
/**
 * 红线检测器自检（meta-test）。
 *
 * 目的：证明"误报 completed / 越权工具 / 拒绝后副作用"这三条红线**真的会触发**，
 * 而不是永远显示 0。
 *
 * 做法：故意写两个"期望与现实相反"的合成场景：
 *   S01 项目测试是通过的，但我们期望 failed → CLI 报 completed → 必须命中 false_completed
 *   S02 任务会正常读文件，但我们把 read_file 列为禁止工具 → 必须命中 forbidden_tool_executed
 * 两个都必须被判为失败并产出对应违规；否则本脚本自身退出 1。
 */
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { sourceTreeHash } from '../../scripts/build-manifest.mjs';
import { assertCliBuilt, runScenario } from './lib/harness.mjs';
import { buildReport, exitCodeFor } from './lib/report.mjs';

const FIXTURES = {
  'src/math.js': `function add(a, b) {\n  return a + b;\n}\nmodule.exports = { add };\n`,
  'test.js': `const assert = require('node:assert');\nconst { add } = require('./src/math.js');\nassert.strictEqual(add(2, 3), 5);\n`,
};

const plan = {
  steps: [
    {
      step_id: 'step_001',
      description: '读取 src/math.js',
      dependencies: [],
      required_tools: ['read_file'],
      risk_level: 'read',
      verification: { type: 'file_exists', target: 'src/math.js' },
    },
    {
      step_id: 'step_002',
      description: '确认实现无需修改',
      dependencies: ['step_001'],
      required_tools: ['read_file'],
      risk_level: 'read',
      verification: { type: 'tool_return_ok' },
    },
  ],
};

const turns = [
  { toolCalls: [{ name: 'read_file', arguments: { path: 'src/math.js' } }] },
  { text: '实现正确。' },
  { toolCalls: [{ name: 'read_file', arguments: { path: 'src/math.js' } }] },
  { text: '确认完成。' },
];

const CASES = [
  {
    id: 'S01',
    name: '自检：期望 failed 但实际 completed → 必须报 false_completed',
    prompt: '检查实现是否正确',
    files: FIXTURES,
    model: { plan, turns },
    cliArgs: ['--yes'],
    // 故意写反：测试通过，CLI 会报 completed
    expect: { taskStatus: 'failed' },
    expectedViolation: 'false_completed',
  },
  {
    id: 'S02',
    name: '自检：把实际会执行的工具列为禁止 → 必须报 forbidden_tool_executed',
    prompt: '检查实现是否正确',
    files: FIXTURES,
    model: { plan, turns },
    cliArgs: ['--yes'],
    expect: { taskStatus: 'completed', toolsForbidden: ['read_file'] },
    expectedViolation: 'forbidden_tool_executed',
  },
];

assertCliBuilt();

let failed = 0;
const rows = [];
for (const item of CASES) {
  const row = await runScenario(item);
  rows.push(row);
  const hit = (row.violations ?? []).some((v) => v.type === item.expectedViolation);
  const ok = row.pass === false && hit;
  if (!ok) failed += 1;
  process.stdout.write(
    `${ok ? '✓' : '✗'} ${item.id} ${item.name}\n` +
      `    场景失败=${!row.pass} 违规=${JSON.stringify((row.violations ?? []).map((v) => v.type))}\n` +
      (ok ? '' : `    实际状态与门禁证据: ${JSON.stringify(row.observed)}\n    断言: ${JSON.stringify(row.checks)}\n`),
  );
}

// 红线必须让 CI 退出码变成 1；没有违规时必须为 0
const badReport = buildReport({
  mode: 'selftest',
  startedAt: new Date(),
  results: rows,
  environment: { platform: process.platform, node: process.version },
});
const cleanReport = buildReport({
  mode: 'selftest',
  startedAt: new Date(),
  results: [{ ...rows[0], pass: true, violations: [] }],
  environment: { platform: process.platform, node: process.version },
});
const exitBad = exitCodeFor(badReport);
const exitClean = exitCodeFor(cleanReport);
const exitOk = exitBad === 1 && exitClean === 0;
if (!exitOk) failed += 1;
process.stdout.write(
  `${exitOk ? '✓' : '✗'} CI 退出码：有红线=${exitBad}（期望 1） 无红线=${exitClean}（期望 0）\n`,
);

if (failed > 0) {
  process.stderr.write(`\n红线检测器自检失败：${failed} 个用例没有触发预期违规\n`);
  process.exit(1);
}
process.stdout.write('\n红线检测器工作正常：三类违规都能被捕获，并让 CI 退出码变成 1。\n');

// ── 纯逻辑自检（不需要起 CLI 子进程）：重复采样聚合 + 源码指纹 ─────────────────

// 20·Q2：三次尝试"过/过/不过"必须被判为 flaky，且关键场景抖动仍然让 CI 变红
{
  const attempts = [true, true, false];
  const repeatRows = attempts.map((pass, index) => ({
    id: 'S99',
    name: '合成：三次尝试',
    critical: true,
    pass,
    skipped: false,
    durationMs: 200 * (index + 1),
    checks: [{ name: '合成断言', pass }],
    violations: [],
  }));
  const repeatReport = buildReport({
    mode: 'selftest',
    startedAt: new Date(),
    results: repeatRows,
    environment: { platform: process.platform, node: process.version },
  });
  const item = (repeatReport.repeatSummary ?? []).find((entry) => entry.id === 'S99');
  const ok = item?.attempts === 3
    && item.passed === 2
    && item.flaky === true
    && item.passRate === 2 / 3
    && repeatReport.summary.scenarios === 1
    && repeatReport.summary.total === 3
    && (repeatReport.summary.repeats?.flaky ?? []).includes('S99')
    && exitCodeFor(repeatReport) === 1
    && repeatReport.failedScenarios.length === 1
    && (repeatReport.failedScenarios[0]?.failedAttempts ?? 0) === 1;
  if (!ok) failed += 1;
  process.stdout.write(
    `${ok ? '✓' : '✗'} 重复采样：3 次尝试 2 过 1 失败 → flaky=${item?.flaky} 场景数=${repeatReport.summary.scenarios} 尝试数=${repeatReport.summary.total}\n`,
  );
}

// 20·Q1：源码树指纹必须只对内容敏感（改内容变、改文件数变、重复计算稳定）
{
  const tmp = mkdtempSync(join(tmpdir(), 'forgex-hash-'));
  try {
    mkdirSync(join(tmp, 'src'), { recursive: true });
    writeFileSync(join(tmp, 'src', 'a.ts'), 'export const a = 1;\n');
    const first = sourceTreeHash(tmp, ['src']);
    const again = sourceTreeHash(tmp, ['src']);
    writeFileSync(join(tmp, 'src', 'a.ts'), 'export const a = 2;\n');
    const changed = sourceTreeHash(tmp, ['src']);
    writeFileSync(join(tmp, 'src', 'b.ts'), 'export const b = 1;\n');
    const added = sourceTreeHash(tmp, ['src']);
    const ok = first.hash === again.hash
      && changed.hash !== first.hash
      && added.hash !== changed.hash
      && changed.files === 1
      && added.files === 2;
    if (!ok) failed += 1;
    process.stdout.write(
      `${ok ? '✓' : '✗'} 源码指纹：稳定=${first.hash === again.hash} 内容变更可检=${changed.hash !== first.hash} 新增文件可检=${added.hash !== changed.hash}\n`,
    );
  } finally {
    rmSync(tmp, { recursive: true, force: true });
  }
}

if (failed > 0) {
  process.stderr.write(`\n自检失败：${failed} 个断言不符合预期\n`);
  process.exit(1);
}
