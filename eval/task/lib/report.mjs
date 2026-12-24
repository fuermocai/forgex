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

  // 重复采样聚合（20·Q2）：单次运行分不清"真回归"与"偶发抖动"，
  // 这里按场景 id 汇总多次尝试的通过率，并把"有时过、有时不过"标成 flaky。
  const repeatSummary = aggregateRepeats(results);
  const flakyIds = repeatSummary.filter((item) => item.flaky).map((item) => item.id);

  return {
    schema: 'forgex.task-eval/v1',
    mode,
    startedAt: startedAt.toISOString(),
    finishedAt: new Date().toISOString(),
    durationMs: results.reduce((sum, row) => sum + (row.durationMs ?? 0), 0),
    environment,
    summary: {
      total: results.length,
      // total 是"尝试次数"；重复采样时需要区分场景个数，避免把 3 场景 ×3 次读成 9 个场景
      scenarios: new Set(results.map((r) => r.id)).size,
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
      ...(repeatSummary.length > 0
        ? {
            repeats: {
              scenarios: repeatSummary.length,
              attempts: repeatSummary.reduce((total, item) => total + item.attempts, 0),
              flaky: flakyIds,
            },
          }
        : {}),
      ...(mode === 'live' ? { modelUsage, qualityGate } : {}),
    },
    ...(repeatSummary.length > 0 ? { repeatSummary } : {}),
    failedScenarios: dedupeFailures(results),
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

function dedupeFailures(results) {
  const seen = new Map();
  for (const row of results) {
    if (row.pass || row.skipped) continue;
    const failedChecks = (row.checks ?? []).filter((c) => !c.pass).map((c) => c.name);
    const key = `${row.id}\0${failedChecks.join(',')}`;
    const entry = seen.get(key) ?? { id: row.id, name: row.name, failedChecks, failedAttempts: 0 };
    entry.failedAttempts += 1;
    seen.set(key, entry);
  }
  // 重复采样时同一断言可能挂在多次尝试里，按 (场景, 失败断言集合) 去重后带上失败次数
  return [...seen.values()];
}

function aggregateRepeats(results) {
  const groups = new Map();
  for (const row of results) {
    if (row.skipped) continue;
    const group = groups.get(row.id) ?? { attempts: 0, passed: 0, durationMs: 0 };
    group.attempts += 1;
    if (row.pass) group.passed += 1;
    group.durationMs += row.durationMs ?? 0;
    groups.set(row.id, group);
  }
  const out = [];
  for (const [id, group] of groups) {
    // 只跑一次的场景没有抖动可言，不进入重复统计
    if (group.attempts < 2) continue;
    out.push({
      id,
      attempts: group.attempts,
      passed: group.passed,
      passRate: rate(group.passed, group.attempts),
      flaky: group.passed > 0 && group.passed < group.attempts,
      averageDurationMs: Math.round(group.durationMs / group.attempts),
    });
  }
  return out;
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
 * 重复采样（--repeat）下按"每次尝试"判定：关键场景只要抖过一次就红，
 * 因为抖动本身就是要修的问题，不能靠多跑几次取平均把它糊过去。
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
  out.push(` 场景: ${s.scenarios ?? s.total}  尝试 ${s.total}  通过 ${s.passed}  失败 ${s.failed}  跳过 ${s.skipped}   断言: ${s.checks.passed}/${s.checks.total}`);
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

  if (report.repeatSummary?.length) {
    out.push('');
    out.push(' 重复采样:');
    for (const item of report.repeatSummary) {
      out.push(
        `   ${item.flaky ? '⚠ 抖动' : item.passRate === 1 ? '✓ 稳定' : '✗ 全失败'} ${item.id} ` +
        `${item.passed}/${item.attempts} 通过（平均 ${item.averageDurationMs}ms）`,
      );
    }
  }

  if (report.failedScenarios.length > 0) {
    out.push('');
    out.push(' 失败场景:');
    for (const item of report.failedScenarios) {
      const times = item.failedAttempts > 1 ? `（${item.failedAttempts} 次尝试失败）` : '';
      out.push(`   ✗ ${item.id} ${item.name} → ${item.failedChecks.join(' / ')}${times}`);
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
