/**
 * `forgex policy explain` 的人类可读输出测试。
 *
 * 只测渲染层：矩阵计算本身由 packages/security/test/policy-explain.test.ts 覆盖。
 * 这里确保表格列宽按显示宽度对齐（中文场景名不会挤歪），且关键说明可见。
 */
import { describe, expect, it } from 'vitest';
import stringWidth from 'string-width';
import { createDefaultPolicySettings, explainPolicy } from '@forgex/security';
import { renderPolicyExplanation, validatePolicyArgs } from '../src/commands/policy.js';

function render(mode: 'readonly' | 'standard' | 'trusted' | 'yolo' = 'standard'): string {
  const explanation = explainPolicy(createDefaultPolicySettings({ workspaceRoots: [process.cwd()], mode }));
  return renderPolicyExplanation(explanation, { configPath: null, sources: ['默认值'] });
}

describe('renderPolicyExplanation', () => {
  it('输出当前模式、审批开关与四个模式列', () => {
    const text = render('standard');
    expect(text).toContain('ForgeX 生效权限策略');
    expect(text).toContain('当前模式：standard');
    expect(text).toContain('写入审批：按工具');
    expect(text).toContain('命令审批：需要');
    for (const mode of ['readonly', 'standard', 'trusted', 'yolo']) {
      expect(text).toContain(mode);
    }
  });

  it('表格每行的显示宽度一致（中文列不会错位）', () => {
    const lines = render('standard').split('\n');
    const headerIndex = lines.findIndex((line) => line.startsWith('场景'));
    expect(headerIndex).toBeGreaterThan(0);
    const tableLines = lines.slice(headerIndex, headerIndex + 6);
    expect(tableLines).toHaveLength(6);
    const widths = new Set(tableLines.map((line) => stringWidth(line)));
    expect(widths.size).toBe(1);
  });

  it('把 standard 的关键语义写进说明', () => {
    const text = render('standard');
    expect(text).toContain('write_file / edit_file / edit_file_hashline');
    expect(text).toContain('apply_workspace_edit');
    expect(text).toContain('不代表沙箱隔离');
    expect(text).toContain('受保护路径');
  });

  it('未找到配置文件时明确说明来源', () => {
    expect(render()).toContain('未找到配置文件，使用默认值');
  });

  it('关闭命令审批并配置 allowedPrograms 后，表格拆出白名单内/外两行且仍对齐', () => {
    const explanation = explainPolicy(createDefaultPolicySettings({
      workspaceRoots: [process.cwd()],
      mode: 'trusted',
      allowedPrograms: ['node'],
      requireApprovalForExecute: false,
    }));
    const text = renderPolicyExplanation(explanation, { configPath: null, sources: ['默认值'] });
    expect(text).toContain('执行命令（白名单内）');
    expect(text).toContain('执行命令（白名单外）');

    const lines = text.split('\n');
    const headerIndex = lines.findIndex((line) => line.startsWith('场景'));
    const tableLines = lines.slice(headerIndex, headerIndex + 7);
    expect(tableLines).toHaveLength(7);
    expect(new Set(tableLines.map((line) => stringWidth(line))).size).toBe(1);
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
