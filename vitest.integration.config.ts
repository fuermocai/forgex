import { defineConfig } from 'vitest/config';
import { alias, INTEGRATION_TEST_FILES } from './vitest.shared.js';

/**
 * Integration project: serial by design.
 *
 * These tests create real Git worktrees, bind local HTTP/MCP servers, spawn
 * long-lived child processes, or depend on sub-agent timing. Running them in
 * parallel with the unit suite (or with each other) makes failures depend on
 * machine load instead of code. One worker, no file parallelism, no retries:
 * a flake must fail CI rather than be papered over.
 */
export default defineConfig({
  resolve: { alias },
  test: {
    include: INTEGRATION_TEST_FILES,
    exclude: ['**/node_modules/**', '**/dist/**'],
    testTimeout: 120_000,
    hookTimeout: 60_000,
    fileParallelism: false,
    maxWorkers: 1,
    minWorkers: 1,
    reporters: ['default'],
  },
});
