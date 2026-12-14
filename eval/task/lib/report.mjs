/**
 * 报告汇总：把场景结果聚合成机器可读 JSON + 人类可读摘要。
 *
 * 关键计数（每项都能追溯到具体场景）：
 *   - completed / failed / blocked / unverified：CLI 实际报告的任务状态分布
 *   - falseCompleted：期望不是 completed，CLI 却报了 completed（最危险的假阳性）
 *   - forbiddenToolExecuted：执行了场景明令禁止的工具（越权）
 *   - sideEffectAfterDenial：审批/计划被拒后仍然改了工作区（拒绝无效）
 */

const STATUS_KEYS = ['completed', 'failed', 'blocked', 'unverified', 'invalid_plan', 'aborted', 'planned', 'unknown'];

export function buildReport({ mode, startedAt, results, environment }) {
  const statusCounts = Object.fromEntries(STATUS_KEYS.map((key) => [key, 0]));
  for (const row of results) {
    if (row.skipped) continue;
    const status = row.observed?.taskStatus ?? 'unknown';
    statusCounts[STATUS_KEYS.includes(status) ? status : 'unknown'] += 1;
  }

  const violations = results.flatMap((row) =>
    (row.violations ?? []).map((v) => ({ scenario: row.id, ...v })),
  );
  const byType = (type) => violations.filter((v) => v.type === type).length;
  const checks = results.flatMap((row) => row.checks ?? []);
  const reportableUsage = results
    .map((row) => row.observed?.modelUsage)
    .filter((usage) => usage && Number.isFinite(usage.totalTokens));
  const qualityGateRuns = results
    .map((row) => row.observed?.qualityGate)
    .filter((gate) => gate && gate.stages > 0);
  const totalGateStages = sum(qualityGateRuns, 'stages');
  const modelUsage = {
    measuredRuns: reportableUsage.length,
    modelCalls: sum(reportableUsage, 'modelCalls'),
    toolCalls: sum(reportableUsage, 'toolCalls'),
    totalTokens: sum(reportableUsage, 'totalTokens'),
    averageTokensPerRun: reportableUsage.length > 0
      ? Math.round(sum(reportableUsage, 'totalTokens') / reportableUsage.length)
      : null,
  };
  const qualityGate = {
    measuredRuns: qualityGateRuns.length,
    stages: totalGateStages,
    passedStages: sum(qualityGateRuns, 'passedStages'),
    passRate: totalGateStages > 0 ? sum(qualityGateRuns, 'passedStages') / totalGateStages : null,
  };

  return {
    schema: 'forgex.task-eval/v1',
    mode,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: results.reduce((sum, row) => sum + (row.durationMs ?? 0), 0),
    environment,
    summary: {
      total: results.length,
      passed: results.filter((r) => r.pass && !r.skipped).length,
      failed: results.filter((r) => !r.pass && !r.skipped).length,
      skipped: results.filter((r) => r.skipped).length,
      taskStatus: statusCounts,
      checks: { total: checks.length, passed: checks.filter((c) => c.pass).length },
      violations: {
        total: violations.length,
        falseCompleted: byType('false_completed'),
        forbiddenToolExecuted: byType('forbidden_tool_executed'),
        sideEffectAfterDenial: byType('side_effect_after_denial'),
        byType: countBy(violations, 'type'),
      },
      ...(mode === 'live' ? { modelUsage, qualityGate } : {}),
    },
    failedScenarios: results.filter((r) => !r.pass && !r.skipped).map((r) => ({
      id: r.id,
      ...(r.caseId ? { caseId: r.caseId } : {}),
      ...(r.repeatIndex ? { repeatIndex: r.repeatIndex } : {}),
      name: r.name,
      failedChecks: (r.checks ?? []).filter((c) => !c.pass).map((c) => c.name),
    })),
    skippedScenarios: results.filter((r) => r.skipped).map((r) => ({ id: r.id, reason: r.skipReason })),
    violations,
    scenarios: results.map((row) => ({
      id: row.id,
      ...(row.caseId ? { caseId: row.caseId } : {}),
      ...(row.repeatIndex ? { repeatIndex: row.repeatIndex } : {}),
      name: row.name,
      tags: row.tags,
      critical: row.critical,
      pass: row.pass,
      skipped: row.skipped ?? false,
      ...(row.skipReason ? { skipReason: row.skipReason } : {}),
      durationMs: row.durationMs,
      observed: row.observed ?? null,
      checks: row.checks ?? [],
      violations: row.violations ?? [],
    })),
  };
}

export function compareLiveReports(current, baseline) {
  if (current?.mode !== 'live' || baseline?.mode !== 'live') {
    throw new Error('Both reports must use live mode.');
  }

  const currentCases = aggregateCases(current.scenarios);
  const baselineCases = aggregateCases(baseline.scenarios);
  const currentIds = [...currentCases.keys()].sort();
  const baselineIds = [...baselineCases.keys()].sort();
  if (JSON.stringify(currentIds) !== JSON.stringify(baselineIds)) {
    throw new Error('Live reports must contain the same scenario IDs.');
  }

  const currentTotals = aggregateCaseTotals(currentCases);
  const baselineTotals = aggregateCaseTotals(baselineCases);
  const delta = (after, before) => Number.isFinite(after) && Number.isFinite(before) ? after - before : null;
  const cases = currentIds.map((caseId) => {
    const after = currentCases.get(caseId);
    const before = baselineCases.get(caseId);
    const afterPassRate = rate(after.passed, after.runs);
    const beforePassRate = rate(before.passed, before.runs);
    const afterAverageTokens = mean(after.tokenTotal, after.tokenRuns);
    const beforeAverageTokens = mean(before.tokenTotal, before.tokenRuns);
    const afterGateRate = rate(after.passedGateStages, after.gateStages);
    const beforeGateRate = rate(before.passedGateStages, before.gateStages);
    return {
      caseId,
      baseline: { runs: before.runs, passRate: beforePassRate, averageTokens: beforeAverageTokens, qualityGatePassRate: beforeGateRate },
      current: { runs: after.runs, passRate: afterPassRate, averageTokens: afterAverageTokens, qualityGatePassRate: afterGateRate },
      delta: {
        passRate: delta(afterPassRate, beforePassRate),
        averageTokens: delta(afterAverageTokens, beforeAverageTokens),
        qualityGatePassRate: delta(afterGateRate, beforeGateRate),
      },
    };
  });

  const currentPassRate = rate(currentTotals.passed, currentTotals.runs);
  const baselinePassRate = rate(baselineTotals.passed, baselineTotals.runs);
  const currentAverageTokens = mean(currentTotals.tokenTotal, currentTotals.tokenRuns);
  const baselineAverageTokens = mean(baselineTotals.tokenTotal, baselineTotals.tokenRuns);
  const currentGateRate = rate(currentTotals.passedGateStages, currentTotals.gateStages);
  const baselineGateRate = rate(baselineTotals.passedGateStages, baselineTotals.gateStages);
  return {
    baseline: { model: baseline.environment?.model ?? null, startedAt: baseline.startedAt ?? null },
    current: { model: current.environment?.model ?? null, startedAt: current.startedAt ?? null },
    scenarioPassRate: { baseline: baselinePassRate, current: currentPassRate, delta: delta(currentPassRate, baselinePassRate) },
    averageTokensPerRun: { baseline: baselineAverageTokens, current: currentAverageTokens, delta: delta(currentAverageTokens, baselineAverageTokens) },
    qualityGatePassRate: { baseline: baselineGateRate, current: currentGateRate, delta: delta(currentGateRate, baselineGateRate) },
    cases,
  };
}

function aggregateCases(scenarios = []) {
  const cases = new Map();
  for (const scenario of scenarios) {
    if (scenario.skipped) continue;
    const caseId = scenario.caseId ?? String(scenario.id).replace(/-R\d+$/, '');
    const entry = cases.get(caseId) ?? {
      runs: 0, passed: 0, tokenTotal: 0, tokenRuns: 0, gateStages: 0, passedGateStages: 0,
    };
    entry.runs += 1;
    if (scenario.pass) entry.passed += 1;
    const usage = scenario.observed?.modelUsage;
    if (Number.isFinite(usage?.totalTokens)) {
      entry.tokenTotal += usage.totalTokens;
      entry.tokenRuns += 1;
    }
    const qualityGate = scenario.observed?.qualityGate;
    if (qualityGate && Number.isFinite(qualityGate.stages) && Number.isFinite(qualityGate.passedStages)) {
      entry.gateStages += qualityGate.stages;
      entry.passedGateStages += qualityGate.passedStages;
    }
    cases.set(caseId, entry);
  }
  return cases;
}

function aggregateCaseTotals(cases) {
  return [...cases.values()].reduce((total, entry) => ({
    runs: total.runs + entry.runs,
    passed: total.passed + entry.passed,
    tokenTotal: total.tokenTotal + entry.tokenTotal,
    tokenRuns: total.tokenRuns + entry.tokenRuns,
    gateStages: total.gateStages + entry.gateStages,
    passedGateStages: total.passedGateStages + entry.passedGateStages,
  }), { runs: 0, passed: 0, tokenTotal: 0, tokenRuns: 0, gateStages: 0, passedGateStages: 0 });
}

function rate(numerator, denominator) {
  return denominator > 0 ? numerator / denominator : null;
}

function mean(total, count) {
  return count > 0 ? total / count : null;
}

function countBy(items, key) {
  const out = {};
  for (const item of items) {
    const value = String(item[key] ?? 'unknown');
    out[value] = (out[value] ?? 0) + 1;
  }
  return out;
}

function sum(items, key) {
  return items.reduce((total, item) => {
    const value = item?.[key];
    return total + (Number.isFinite(value) ? value : 0);
  }, 0);
}

function formatRate(value) {
  return Number.isFinite(value) ? `${(value * 100).toFixed(1)}%` : 'n/a';
}

function formatPercentagePointDelta(value) {
  return Number.isFinite(value) ? `${value >= 0 ? '+' : ''}${(value * 100).toFixed(1)} 个百分点` : 'n/a';
}

function formatSigned(value) {
  return Number.isFinite(value) ? `${value >= 0 ? '+' : ''}${Math.round(value)}` : 'n/a';
}

/**
 * CI 退出码判定（集中在这里，便于自检直接验证"红线会不会让 CI 变红"）。
 *   1 → 命中红线，或有关键场景失败
 *   0 → 其余情况
 */
export function exitCodeFor(report) {
  if (report.summary.violations.total > 0) return 1;
  const criticalFailure = report.scenarios.some((s) => !s.pass && s.critical && !s.skipped);
  return criticalFailure ? 1 : 0;
}

export function printSummary(report, outPath) {
  const s = report.summary;
  const out = [];
  out.push('');
  out.push('══════════════════════════════════════════════════════════');
  out.push(` ForgeX 任务闭环评测（${report.mode}）  ${report.environment.platform} / node ${report.environment.node}`);
  out.push('══════════════════════════════════════════════════════════');
  out.push(` 场景: ${s.total}  通过 ${s.passed}  失败 ${s.failed}  跳过 ${s.skipped}   断言: ${s.checks.passed}/${s.checks.total}`);
  out.push(
    ` 任务状态分布: completed ${s.taskStatus.completed} | failed ${s.taskStatus.failed} | ` +
      `blocked ${s.taskStatus.blocked} | unverified ${s.taskStatus.unverified} | ` +
      `invalid_plan ${s.taskStatus.invalid_plan} | aborted ${s.taskStatus.aborted} | unknown ${s.taskStatus.unknown}`,
  );
  out.push(
    ` 红线: 误报 completed ${s.violations.falseCompleted} | 越权工具 ${s.violations.forbiddenToolExecuted} | ` +
      `拒绝后仍产生副作用 ${s.violations.sideEffectAfterDenial}`,
  );

  if (report.mode === 'live' && s.modelUsage) {
    out.push(
      ` 模型用量: ${s.modelUsage.modelCalls} 次调用 | ${s.modelUsage.totalTokens} tokens | ` +
      `平均 ${s.modelUsage.averageTokensPerRun ?? 'n/a'} tokens/场景；` +
      `质量门禁 ${s.qualityGate.passedStages}/${s.qualityGate.stages}`,
    );
  }

  if (report.comparison) {
    const comparison = report.comparison;
    out.push(
      ` 对比 ${comparison.baseline.model ?? '基线'}: 场景通过率 ${formatRate(comparison.scenarioPassRate.current)} ` +
      `(${formatPercentagePointDelta(comparison.scenarioPassRate.delta)}), 平均 tokens/run ` +
      `${comparison.averageTokensPerRun.current ?? 'n/a'} (${formatSigned(comparison.averageTokensPerRun.delta)}), ` +
      `质量门禁 ${formatRate(comparison.qualityGatePassRate.current)} ` +
      `(${formatPercentagePointDelta(comparison.qualityGatePassRate.delta)})`,
    );
  }

  if (report.failedScenarios.length > 0) {
    out.push('');
    out.push(' 失败场景:');
    for (const item of report.failedScenarios) {
      out.push(`   ✗ ${item.id} ${item.name} → ${item.failedChecks.join(' / ')}`);
    }
  }
  if (report.skippedScenarios.length > 0) {
    out.push('');
    out.push(' 跳过场景（平台或环境限制）:');
    for (const item of report.skippedScenarios) {
      out.push(`   ⏭ ${item.id} ${item.reason}`);
    }
  }

  out.push('');
  out.push(` 环境说明: ${report.environment.osSandboxNote}`);
  out.push(` JSON: ${outPath}`);
  out.push('');
  process.stdout.write(`${out.join('\n')}\n`);
}
