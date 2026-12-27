import { describe, expect, it } from 'vitest';
import { PolicyEngine, createDefaultPolicySettings } from '../src/index.js';

const engine = new PolicyEngine();
const settings = createDefaultPolicySettings({ workspaceRoots: [process.cwd()], protectedPaths: ['.env'] });

describe('protected paths in yolo mode', () => {
  it('allows protected-path reads in the explicit open mode', () => {
    const result = engine.evaluate({
      tool: 'read_file',
      riskLevel: 'read',
      facts: { paths: ['.env'] },
      settings,
    });
    expect(result.decision).toBe('allow');
  });

  it('still hard-denies writes to protected paths', () => {
    const result = engine.evaluate({
      tool: 'edit_file',
      riskLevel: 'write',
      facts: { paths: ['.env'] },
      settings,
    });
    expect(result.decision).toBe('deny');
    expect(result.rule).toBe('protected_path');
  });

  it('plan mode blocks protected-path reads as well as other non-read operations', () => {
    const result = engine.evaluate({
      tool: 'edit_file',
      riskLevel: 'write',
      facts: { paths: ['src/app.ts'] },
      settings: { ...settings, readOnly: true },
    });
    expect(result.decision).toBe('deny');
    expect(result.rule).toBe('plan_read_only');
  });
});
