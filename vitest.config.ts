import { defineConfig } from 'vitest/config';
import { alias, INTEGRATION_TEST_FILES } from './vitest.shared.js';

/**
 * Unit project: fast, parallel, no real worktree / long-lived process cases.
 * Integration cases live in `vitest.integration.config.ts` and run serially.
 */
export default defineConfig({
  resolve: { alias },
  test: {
    include: ['packages/*/test/**/*.test.ts', 'apps/*/test/**/*.test.ts', 'tests/**/*.test.ts'],
    exclude: ['**/node_modules/**', '**/dist/**', ...INTEGRATION_TEST_FILES],
    testTimeout: 30_000,
    hookTimeout: 30_000,
    reporters: ['default'],
  },
});
