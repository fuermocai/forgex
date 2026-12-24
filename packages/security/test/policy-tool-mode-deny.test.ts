import { describe, expect, it } from 'vitest';
import { PolicyEngine, createDefaultPolicySettings } from '../src/index.js';

const engine = new PolicyEngine();

function settings(mode: 'readonly' | 'standard' | 'trusted' | 'yolo') {
  return createDefaultPolicySettings({ workspaceRoots: [process.cwd()], mode });
}

describe('工具声明的模式级硬拒绝（denyInModes）', () => {
  it('声明 yolo 后，yolo 模式直接拒绝，不受模式矩阵放行影响', () => {
    const result = engine.evaluate({
      tool: 'mcp__srv__remote',
      riskLevel: 'privileged',
      denyInModes: ['yolo'],
      settings: settings('yolo'),
    });

    expect(result.decision).toBe('deny');
    expect(result.rule).toBe('tool_mode_denied');
  });

  it('同一工具在 trusted 模式不受影响，仍由矩阵要求审批', () => {
    const result = engine.evaluate({
      tool: 'mcp__srv__remote',
      riskLevel: 'privileged',
      denyInModes: ['yolo'],
      settings: settings('trusted'),
    });

    expect(result.decision).toBe('ask');
  });

  it('未声明 denyInModes 时，yolo 仍按矩阵放行', () => {
    const result = engine.evaluate({
      tool: 'mcp__srv__remote',
      riskLevel: 'privileged',
      settings: settings('yolo'),
    });

    expect(result.decision).toBe('allow');
  });

  it('模式级拒绝早于工具策略覆盖，allow 也不能解锁', () => {
    const base = settings('yolo');
    const result = engine.evaluate({
      tool: 'mcp__srv__remote',
      riskLevel: 'privileged',
      denyInModes: ['yolo'],
      settings: { ...base, toolPolicies: { 'mcp__srv__remote': 'allow' } },
    });

    expect(result.decision).toBe('deny');
    expect(result.rule).toBe('tool_mode_denied');
  });

  it('只拒绝声明的模式，其余模式照常判定', () => {
    const result = engine.evaluate({
      tool: 'mcp__srv__remote',
      riskLevel: 'privileged',
      denyInModes: ['readonly'],
      settings: settings('yolo'),
    });

    expect(result.decision).toBe('allow');
  });
});
