import { fileURLToPath } from 'node:url';

const r = (p: string) => fileURLToPath(new URL(p, import.meta.url));

/** Source aliases shared by the unit and integration Vitest projects. */
export const alias = {
  '@forgex/shared': r('./packages/shared/src/index.ts'),
  '@forgex/models': r('./packages/models/src/index.ts'),
  '@forgex/security': r('./packages/security/src/index.ts'),
  '@forgex/devops': r('./packages/devops/src/index.ts'),
  '@forgex/tools': r('./packages/tools/src/index.ts'),
  '@forgex/core': r('./packages/core/src/index.ts'),
  '@forgex/workflows': r('./packages/workflows/src/index.ts'),
  '@forgex/sandbox': r('./packages/sandbox/src/index.ts'),
  '@forgex/approval': r('./packages/approval/src/index.ts'),
  '@forgex/integrations': r('./packages/integrations/src/index.ts'),
  '@forgex/observability': r('./packages/observability/src/index.ts'),
  '@forgex/recovery': r('./packages/recovery/src/index.ts'),
  '@forgex/quality-gate': r('./packages/quality-gate/src/index.ts'),
  '@forgex/requirement-engine': r('./packages/requirement-engine/src/index.ts'),
  '@forgex/autonomous': r('./packages/autonomous/src/index.ts'),
  '@forgex/orchestrator': r('./packages/orchestrator/src/index.ts'),
};

/**
 * Tests that create real Git worktrees, spawn long-lived child processes,
 * bind local servers, or run timing-sensitive sub-agent lifecycles.
 *
 * They are excluded from the parallel unit project and run serially in
 * `vitest.integration.config.ts`. Keep this list intentionally small: it is a
 * stability boundary, not a place to park slow-but-safe tests.
 */
export const INTEGRATION_TEST_FILES = [
  'apps/cli/test/subagent-manager.test.ts',
  'apps/cli/test/review-worktree.test.ts',
  'apps/cli/test/windows-srt-policy.test.ts',
  'apps/desktop/test/desktop-ssh-git.test.ts',
  'packages/core/test/subagent-runner.test.ts',
  'packages/core/test/background-dispatcher.test.ts',
  'packages/devops/test/devops.test.ts',
  'packages/tools/test/tools.test.ts',
  'packages/tools/test/process-runner.test.ts',
  'packages/tools/test/run-command-background.test.ts',
  'packages/tools/test/code-session.test.ts',
  'packages/tools/test/dap-debug.test.ts',
  'packages/tools/test/browser-automation.test.ts',
  'packages/integrations/test/mcp-stdio.test.ts',
  'packages/sandbox/test/sandbox.test.ts',
  'tests/integration/mcp-runtime.test.ts',
  'tests/integration/recovery-e2e.test.ts',
  'tests/security/sandbox-security.test.ts',
  'tests/benchmark/v04-benchmark.test.ts',
];
