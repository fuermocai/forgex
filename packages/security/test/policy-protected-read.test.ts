import { describe, expect, it } from 'vitest';
import { PolicyEngine, createDefaultPolicySettings } from '../src/index.js';

const engine = new PolicyEngine();
const settings = (mode: 'readonly' | 'standard' | 'trusted' | 'yolo') =>
  createDefaultPolicySettings({ workspaceRoots: [process.cwd()], mode, protectedPaths: ['.env'] });

describe('受保护路径的读取', () => {
  it('只读工具读受保护路径降级为审批，而不是直接放行', () => {
    const result = engine.evaluate({
      tool: 'read_file',
      riskLevel: 'read',
      facts: { paths: ['.env'] },
      settings: settings('standard'),
    });

    expect(result.decision).toBe('ask');
    expect(result.rule).toBe('protected_path_read');
  });

  it('读其他文件不受影响', () => {
    const result = engine.evaluate({
      tool: 'read_file',
      riskLevel: 'read',
      facts: { paths: ['src/app.ts'] },
      settings: settings('standard'),
    });

    expect(result.decision).toBe('allow');
  });

  it('写入受保护路径仍然硬拒绝', () => {
    const result = engine.evaluate({
      tool: 'edit_file',
      riskLevel: 'write',
      facts: { paths: ['.env'] },
      settings: settings('standard'),
    });

    expect(result.decision).toBe('deny');
    expect(result.rule).toBe('protected_path');
  });

  it('yolo 模式保持显式全信任，读取放行', () => {
    const result = engine.evaluate({
      tool: 'read_file',
      riskLevel: 'read',
      facts: { paths: ['.env'] },
      settings: settings('yolo'),
    });

    expect(result.decision).toBe('allow');
  });

  it('readonly 模式下读取受保护路径仍需确认', () => {
    const result = engine.evaluate({
      tool: 'read_file',
      riskLevel: 'read',
      facts: { paths: ['.env'] },
      settings: settings('readonly'),
    });

    expect(result.decision).toBe('ask');
  });
});
