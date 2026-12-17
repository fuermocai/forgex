import { describe, expect, it } from 'vitest';
import {
  FilesystemConfigSchema,
  SandboxRuntimeConfigSchema,
} from '@anthropic-ai/sandbox-runtime/dist/sandbox/sandbox-config.js';

describe('sandbox-runtime Zod 4 compatibility patch', () => {
  it('accepts a valid minimal config and retains the path validation message', () => {
    const config = SandboxRuntimeConfigSchema.safeParse({
      network: { allowedDomains: [], deniedDomains: [] },
      filesystem: { denyRead: [], allowWrite: [], denyWrite: [] },
    });
    expect(config.success).toBe(true);

    const invalidPath = FilesystemConfigSchema.safeParse({
      denyRead: [{}],
      allowWrite: [],
      denyWrite: [],
    });
    expect(invalidPath.success).toBe(false);
    if (!invalidPath.success) {
      expect(invalidPath.error.issues.map((issue) => issue.message)).toContain(
        'Expected a path, or { "path": "<path>", "literal": true }',
      );
    }
  });

  it('rejects oversized config arrays before validating their entries', () => {
    const oversized = FilesystemConfigSchema.safeParse({
      denyRead: Array.from({ length: 4097 }, () => ({})),
      allowWrite: [],
      denyWrite: [],
    });

    expect(oversized.success).toBe(false);
    if (!oversized.success) {
      expect(oversized.error.issues).toHaveLength(1);
      expect(oversized.error.issues[0]?.code).toBe('too_big');
    }
  });
});
