/**
 * 文档与运行时策略的一致性守卫。
 *
 * `docs/SECURITY.md` 里的模式矩阵是给人读的静态表，`explainPolicy()` 是运行时
 * 判定。两边一旦漂移，用户会按文档预期审批行为。这个测试直接解析文档表格，
 * 与默认配置下的解释结果逐格比对；改策略或改表格都会在这里失败。
 */
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';
import type { PermissionMode } from '@forgex/shared';
import {
  POLICY_EXPLAIN_MODE_ORDER,
  createDefaultPolicySettings,
  explainPolicy,
  type PolicyExplanation,
} from '../src/index.js';

const SECURITY_DOC_PATH = fileURLToPath(new URL('../../../docs/SECURITY.md', import.meta.url));
const MODE_PATTERN = /`(readonly|standard|trusted|yolo)`/;

interface DocRow {
  mode: PermissionMode;
  read: string;
  write: string;
  execute: string;
  privileged: string;
}

/** 把 `| a | b |` 拆成 ['a','b']，去掉首尾空段 */
function splitRow(line: string): string[] {
  return line.split('|').slice(1, -1).map((cell) => cell.trim());
}

/** write 列在 standard 行是复合描述，按文档原文解析成两档 */
function parseWriteCell(cell: string): { code: string; other: string } {
  if (cell === 'allow' || cell === 'deny') return { code: cell, other: cell };
  if (cell.includes('常规本地文件编辑 allow') && cell.includes('其余 ask')) {
    return { code: 'allow', other: 'ask' };
  }
  throw new Error(`无法解析 docs/SECURITY.md 的 write 列：${cell}`);
}

function readDocRows(content: string): DocRow[] {
  const rows: DocRow[] = [];
  for (const line of content.split(/\r?\n/)) {
    if (!line.startsWith('| `')) continue;
    const cells = splitRow(line);
    const modeMatch = MODE_PATTERN.exec(cells[0] ?? '');
    if (!modeMatch || cells.length < 5) continue;
    rows.push({
      mode: modeMatch[1] as PermissionMode,
      read: cells[1]!,
      write: cells[2]!,
      execute: cells[3]!,
      privileged: cells[4]!,
    });
  }
  return rows;
}

function decisionOf(explanation: PolicyExplanation, mode: PermissionMode, caseId: string): string {
  const entry = explanation.modes.find((item) => item.mode === mode);
  const found = entry?.cases.find((item) => item.case === caseId);
  if (!found) throw new Error(`矩阵缺少 ${mode}/${caseId}`);
  return found.decision;
}

describe('docs/SECURITY.md 权限矩阵与 explainPolicy 一致', () => {
  it('四档模式的每个格子都与运行时判定相同', async () => {
    const content = await readFile(SECURITY_DOC_PATH, 'utf8');
    const rows = readDocRows(content);

    expect(rows.map((row) => row.mode)).toEqual([...POLICY_EXPLAIN_MODE_ORDER]);

    const settings = createDefaultPolicySettings({ workspaceRoots: [process.cwd()] });
    for (const row of rows) {
      const explanation = explainPolicy({ ...settings, mode: row.mode });
      const write = parseWriteCell(row.write);
      expect(decisionOf(explanation, row.mode, 'read'), `${row.mode} read`).toBe(row.read);
      expect(decisionOf(explanation, row.mode, 'write_code'), `${row.mode} write_code`).toBe(write.code);
      expect(decisionOf(explanation, row.mode, 'write_other'), `${row.mode} write_other`).toBe(write.other);
      expect(decisionOf(explanation, row.mode, 'execute'), `${row.mode} execute`).toBe(row.execute);
      expect(decisionOf(explanation, row.mode, 'privileged'), `${row.mode} privileged`).toBe(row.privileged);
    }
  });
});
