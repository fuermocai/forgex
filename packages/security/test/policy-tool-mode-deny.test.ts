import { describe, expect, it } from 'vitest';
import { PolicyEngine, createDefaultPolicySettings } from '../src/index.js';

const engine = new PolicyEngine();
const settings = createDefaultPolicySettings({ workspaceRoots: [process.cwd()] });

describe('tool-level hard denial', () => {
  it('denyInModes rejects a tool even in the open mode', () => {
    const result = engine.evaluate({
      tool: 'mcp__srv__remote',
      riskLevel: 'privileged',
      denyInModes: ['yolo'],
      settings,
    });
    expect(result.decision).toBe('deny');
    expect(result.rule).toBe('tool_mode_denied');
  });

  it('allows an unblocked tool when no hard denial applies', () => {
    const result = engine.evaluate({
      tool: 'local_tool',
      riskLevel: 'privileged',
      settings,
    });
    expect(result.decision).toBe('allow');
  });

  it('tool policy deny cannot be overridden by the open mode', () => {
    const result = engine.evaluate({
      tool: 'mcp__srv__remote',
      riskLevel: 'privileged',
      denyInModes: ['yolo'],
      settings: { ...settings, toolPolicies: { 'mcp__srv__remote': 'deny' } },
    });
    expect(result.decision).toBe('deny');
    expect(result.rule).toBe('tool_mode_denied');
  });

  it('external tags remain blocked in yolo', () => {
    const result = engine.evaluate({
      tool: 'external_remote',
      riskLevel: 'execute',
      tags: ['external'],
      settings,
    });
    expect(result.decision).toBe('deny');
    expect(result.rule).toBe('external_tool_in_yolo');
  });
});
