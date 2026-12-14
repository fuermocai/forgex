import type { RunMetrics } from '@forgex/shared';

/** One persisted Agent.run metrics snapshot associated with a task run. */
export interface UsageMetricsEvent {
  sessionId: string;
  timestamp: string;
  metrics: Partial<RunMetrics>;
}

export interface UsageRunInput {
  runId: string;
  createdAt: string;
  status: string;
  model: string;
  modelCalls: number;
  toolCalls: number;
  totalTokens: number;
  metricsSource: string;
  metrics: readonly UsageMetricsEvent[];
}

/** Rates are intentionally supplied by the caller; amounts are USD per 1,000,000 tokens. */
export interface UsageRates {
  inputUsdPerMillionTokens: number;
  outputUsdPerMillionTokens: number;
}

export interface UsageRunReport {
  runId: string;
  createdAt: string;
  status: string;
  model: string;
  modelCalls: number;
  toolCalls: number;
  totalTokens: number;
  promptTokens: number | null;
  completionTokens: number | null;
  cachedPromptTokens: number | null;
  cacheCreationPromptTokens: number | null;
  usageDetail: 'complete' | 'unavailable';
  usageDetailReason: string | null;
  estimatedUsd: number | null;
  estimatedUsdUnavailableReason: string | null;
}

export interface UsageReport {
  generatedAt: string;
  rates: UsageRates | null;
  totals: {
    runs: number;
    modelCalls: number;
    toolCalls: number;
    totalTokens: number;
    completeUsageRuns: number;
    promptTokens: number | null;
    completionTokens: number | null;
    cachedPromptTokens: number | null;
    cacheCreationPromptTokens: number | null;
    estimatedUsd: number | null;
    estimatedUsdUnavailableReason: string | null;
  };
  runs: UsageRunReport[];
}

/**
 * Summarizes persisted task usage. A breakdown is treated as complete only when
 * its per-session metrics reconcile with the task's durable token and call totals.
 */
export function createUsageReport(inputs: readonly UsageRunInput[], rates: UsageRates | null = null): UsageReport {
  if (rates && (!isNonNegativeFinite(rates.inputUsdPerMillionTokens)
    || !isNonNegativeFinite(rates.outputUsdPerMillionTokens))) {
    throw new RangeError('Usage rates must be finite, non-negative USD per 1,000,000 tokens.');
  }
  const runs = inputs.map((input) => createRunReport(input, rates));
  const everyRunHasBreakdown = runs.every((run) => run.usageDetail === 'complete');
  const promptTokens = everyRunHasBreakdown ? sum(runs.map((run) => run.promptTokens!)) : null;
  const completionTokens = everyRunHasBreakdown ? sum(runs.map((run) => run.completionTokens!)) : null;
  const cacheTokensAvailable = everyRunHasBreakdown
    && runs.every((run) => run.cachedPromptTokens !== null && run.cacheCreationPromptTokens !== null);
  const estimatedUsdUnavailableReason = rates === null
    ? 'input/output USD rates were not supplied'
    : !everyRunHasBreakdown
      ? 'one or more task runs have no complete input/output token breakdown'
      : null;

  return {
    generatedAt: new Date().toISOString(),
    rates,
    totals: {
      runs: runs.length,
      modelCalls: sum(runs.map((run) => run.modelCalls)),
      toolCalls: sum(runs.map((run) => run.toolCalls)),
      totalTokens: sum(runs.map((run) => run.totalTokens)),
      completeUsageRuns: runs.filter((run) => run.usageDetail === 'complete').length,
      promptTokens,
      completionTokens,
      cachedPromptTokens: cacheTokensAvailable ? sum(runs.map((run) => run.cachedPromptTokens!)) : null,
      cacheCreationPromptTokens: cacheTokensAvailable ? sum(runs.map((run) => run.cacheCreationPromptTokens!)) : null,
      estimatedUsd: rates !== null && everyRunHasBreakdown
        ? roundUsd(sum(runs.map((run) => run.estimatedUsd!)))
        : null,
      estimatedUsdUnavailableReason,
    },
    runs,
  };
}

function createRunReport(input: UsageRunInput, rates: UsageRates | null): UsageRunReport {
  const detail = summarizeMetrics(input);
  const estimatedUsdUnavailableReason = rates === null
    ? 'input/output USD rates were not supplied'
    : detail.reason !== null
      ? detail.reason
      : null;
  const estimatedUsd = rates !== null && detail.reason === null
    ? roundUsd((detail.promptTokens! * rates.inputUsdPerMillionTokens
      + detail.completionTokens! * rates.outputUsdPerMillionTokens) / 1_000_000)
    : null;

  return {
    runId: input.runId,
    createdAt: input.createdAt,
    status: input.status,
    model: input.model,
    modelCalls: input.modelCalls,
    toolCalls: input.toolCalls,
    totalTokens: input.totalTokens,
    promptTokens: detail.promptTokens,
    completionTokens: detail.completionTokens,
    cachedPromptTokens: detail.cachedPromptTokens,
    cacheCreationPromptTokens: detail.cacheCreationPromptTokens,
    usageDetail: detail.reason === null ? 'complete' : 'unavailable',
    usageDetailReason: detail.reason,
    estimatedUsd,
    estimatedUsdUnavailableReason,
  };
}

function summarizeMetrics(input: UsageRunInput): {
  promptTokens: number | null;
  completionTokens: number | null;
  cachedPromptTokens: number | null;
  cacheCreationPromptTokens: number | null;
  reason: string | null;
} {
  if (input.metricsSource !== 'recorded') {
    return unavailable('task metrics are not marked as fully recorded');
  }
  if (input.metrics.length === 0) {
    return input.modelCalls === 0 && input.totalTokens === 0
      ? { promptTokens: 0, completionTokens: 0, cachedPromptTokens: 0, cacheCreationPromptTokens: 0, reason: null }
      : unavailable('no persisted per-session model usage snapshots were found');
  }

  let promptTokens = 0;
  let completionTokens = 0;
  let totalTokens = 0;
  let modelCalls = 0;
  let cachedPromptTokens = 0;
  let cacheCreationPromptTokens = 0;
  let cacheBreakdownAvailable = true;

  for (const event of input.metrics) {
    const metrics = event.metrics;
    const numeric = [metrics.promptTokens, metrics.completionTokens, metrics.totalTokens, metrics.modelCalls];
    if (numeric.some((value) => !isNonNegativeInteger(value))) {
      return unavailable('a persisted usage snapshot lacks valid input/output token fields');
    }
    if (metrics.promptTokens! + metrics.completionTokens! !== metrics.totalTokens) {
      return unavailable('a persisted usage snapshot has inconsistent input/output and total token counts');
    }
    promptTokens += metrics.promptTokens!;
    completionTokens += metrics.completionTokens!;
    totalTokens += metrics.totalTokens!;
    modelCalls += metrics.modelCalls!;

    if (isNonNegativeInteger(metrics.cachedPromptTokens) && isNonNegativeInteger(metrics.cacheCreationPromptTokens)) {
      cachedPromptTokens += metrics.cachedPromptTokens;
      cacheCreationPromptTokens += metrics.cacheCreationPromptTokens;
    } else {
      cacheBreakdownAvailable = false;
    }
  }

  if (modelCalls !== input.modelCalls || totalTokens !== input.totalTokens) {
    return unavailable('session usage snapshots do not reconcile with the task run totals');
  }
  return {
    promptTokens,
    completionTokens,
    cachedPromptTokens: cacheBreakdownAvailable ? cachedPromptTokens : null,
    cacheCreationPromptTokens: cacheBreakdownAvailable ? cacheCreationPromptTokens : null,
    reason: null,
  };
}

function unavailable(reason: string) {
  return {
    promptTokens: null,
    completionTokens: null,
    cachedPromptTokens: null,
    cacheCreationPromptTokens: null,
    reason,
  };
}

function isNonNegativeFinite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0;
}

function isNonNegativeInteger(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function sum(values: readonly number[]): number {
  return values.reduce((total, value) => total + value, 0);
}

function roundUsd(amount: number): number {
  return Math.round(amount * 100_000_000) / 100_000_000;
}
