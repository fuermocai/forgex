import { describe, expect, it, vi } from 'vitest';
import { UnifiedHarness, RunMetricsCollector, MetricsCollector as LegacyRunMetricsCollector } from '@forgex/core';
import { AggregateMetricsCollector, MetricsCollector as LegacyAggregateMetricsCollector } from '@forgex/observability';
import { CommandQualityGate, resolveVerificationStages as sharedResolveVerificationStages } from '@forgex/quality-gate';
import type { ToolResult } from '@forgex/shared';
import { UnifiedHarness as CliHarness } from '../src/task-run/unified-harness.js';
import { ProductionQualityGate } from '../src/task-run/production-quality-gate.js';
import { resolveVerificationStages as cliResolveVerificationStages } from '../src/task-run/verification-provider.js';

describe('Runtime consolidation compatibility', () => {
  it('uses the same harness and detector implementation in CLI and reusable packages', () => {
    expect(CliHarness).toBe(UnifiedHarness);
    expect(cliResolveVerificationStages).toBe(sharedResolveVerificationStages);
    expect(ProductionQualityGate.prototype).toBeInstanceOf(CommandQualityGate);
  });

  it('keeps the old metrics names as aliases without introducing duplicate collectors', () => {
    expect(LegacyRunMetricsCollector).toBe(RunMetricsCollector);
    expect(LegacyAggregateMetricsCollector).toBe(AggregateMetricsCollector);
    const run = new RunMetricsCollector('test-session');
    run.recordRetry();
    expect(run.finish(Date.now(), 1).retries).toBe(1);
    const aggregate = new AggregateMetricsCollector();
    aggregate.record('latency', 10);
    aggregate.record('latency', 20);
    expect(aggregate.p95('latency')).toBe(20);
  });

  it('runs the shared command gate through the injected dispatcher without a CLI runtime', async () => {
    const response: ToolResult = {
      ok: true, summary: 'test passed', data: { code: 0 },
      truncated: false, durationMs: 1, bytes: 10, auditId: 'test-audit',
      executionState: 'completed',
    };
    const execute = vi.fn(async (_call: unknown, _options: unknown) => response);
    const gate = new CommandQualityGate({ execute }, {
      auto: false,
      commands: [{ name: 'tests', program: 'test-program', args: ['check'] }],
    });
    const signal = new AbortController().signal;
    const result = await gate.run({ cwd: process.cwd(), sessionId: 'test-session', signal });
    expect(result.verdict).toBe('passed');
    expect(result.run_count).toBe(1);
    expect(execute).toHaveBeenCalledTimes(1);
    expect(execute).toHaveBeenCalledWith(
      expect.objectContaining({ function: expect.objectContaining({ name: 'run_command' }) }),
      { sessionId: 'test-session', signal },
    );
  });
});
