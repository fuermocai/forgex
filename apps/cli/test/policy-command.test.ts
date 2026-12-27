import { describe, expect, it } from 'vitest';
import stringWidth from 'string-width';
import { createDefaultPolicySettings, explainPolicy } from '@forgex/security';
import { renderPolicyExplanation, validatePolicyArgs } from '../src/commands/policy.js';

function render(): string {
  const explanation = explainPolicy(createDefaultPolicySettings({ workspaceRoots: [process.cwd()] }));
  return renderPolicyExplanation(explanation, { configPath: null, sources: ['默认值'] });
}

describe('renderPolicyExplanation', () => {
  it('只显示唯一放开模式与风险判定', () => {
    const text = render();
    expect(text).toContain('ForgeX 生效权限策略');
    expect(text).toContain('当前模式：yolo');
    expect(text).toContain('逐项审批：关闭');
    expect(text).toContain('yolo');
    expect(text).not.toContain('standard');
  });

  it('表格每行的显示宽度一致（中文列不会错位）', () => {
    const lines = render().split('\n');
    const headerIndex = lines.findIndex((line) => line.startsWith('场景'));
    expect(headerIndex).toBeGreaterThan(0);
    const tableLines = lines.slice(headerIndex, headerIndex + 6);
    expect(tableLines).toHaveLength(6);
    expect(new Set(tableLines.map((line) => stringWidth(line))).size).toBe(1);
  });

  it('说明硬拒绝、受保护路径和沙箱要求', () => {
    const text = render();
    expect(text).toContain('不逐项审批');
    expect(text).toContain('OS 沙箱');
    expect(text).toContain('受保护路径');
  });

  it('未找到配置文件时明确说明来源', () => {
    expect(render()).toContain('未找到配置文件，使用默认值');
  });
});

describe('validatePolicyArgs', () => {
  it('裸 policy 与 policy explain 都合法', () => {
    expect(validatePolicyArgs([])).toEqual({ ok: true, subcommand: 'explain' });
    expect(validatePolicyArgs(['explain'])).toEqual({ ok: true, subcommand: 'explain' });
  });

  it('未知子命令与多余参数返回用法错误', () => {
    const unknown = validatePolicyArgs(['show']);
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) expect(unknown.message).toContain('未知的 policy 子命令：show');

    const extra = validatePolicyArgs(['explain', 'json']);
    expect(extra.ok).toBe(false);
    if (!extra.ok) expect(extra.message).toContain('不接受额外参数：json');
  });
});
