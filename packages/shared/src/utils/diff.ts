/**
 * 轻量 unified diff 生成器。
 *
 * 为什么自己实现：
 *  - 避免为一次展示引入第三方 diff 库（减少供应链面）；
 *  - 只需覆盖 edit_file 产生的局部修改，不需要完整 git 语义。
 *
 * 算法：先剥离公共前后缀，再对剩余部分做 LCS 动态规划；
 * 规模超过阈值时退化为"整段替换"，保证不会因超大文件卡死。
 */

import { stripVTControlCharacters } from 'node:util';
import type { FileChangeLine, FileChangePreview } from '../types/index.js';
import { redactText } from './redact.js';

const MAX_DP_CELLS = 4_000_000;
const MAX_PREVIEW_LINES = 40;
const MAX_LINE_CHARS = 240;
const MAX_OVERWRITE_LINES = 50_000;

export interface DiffStat {
  added: number;
  removed: number;
}

interface Op {
  kind: 'equal' | 'add' | 'del';
  text: string;
}

function splitLines(text: string): string[] {
  // 保留行尾换行的语义：末尾换行不产生额外空行
  const normalized = text.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

function toOps(oldLines: string[], newLines: string[]): Op[] {
  let start = 0;
  while (start < oldLines.length && start < newLines.length && oldLines[start] === newLines[start]) start += 1;
  let endOld = oldLines.length;
  let endNew = newLines.length;
  while (endOld > start && endNew > start && oldLines[endOld - 1] === newLines[endNew - 1]) {
    endOld -= 1;
    endNew -= 1;
  }

  const prefix = oldLines.slice(0, start).map<Op>((text) => ({ kind: 'equal', text }));
  const suffix = oldLines.slice(endOld).map<Op>((text) => ({ kind: 'equal', text }));
  const a = oldLines.slice(start, endOld);
  const b = newLines.slice(start, endNew);

  if (a.length === 0 && b.length === 0) return prefix.concat(suffix);
  if (a.length * b.length > MAX_DP_CELLS) {
    const middle: Op[] = [
      ...a.map<Op>((text) => ({ kind: 'del', text })),
      ...b.map<Op>((text) => ({ kind: 'add', text })),
    ];
    return [...prefix, ...middle, ...suffix];
  }

  // LCS 表：lcs[i][j] = a[i..] 与 b[j..] 的最长公共子序列长度
  const rows = a.length + 1;
  const cols = b.length + 1;
  const lcs: Uint32Array = new Uint32Array(rows * cols);
  for (let i = a.length - 1; i >= 0; i -= 1) {
    for (let j = b.length - 1; j >= 0; j -= 1) {
      lcs[i * cols + j] =
        a[i] === b[j]
          ? lcs[(i + 1) * cols + (j + 1)]! + 1
          : Math.max(lcs[(i + 1) * cols + j]!, lcs[i * cols + (j + 1)]!);
    }
  }

  const middle: Op[] = [];
  let i = 0;
  let j = 0;
  while (i < a.length && j < b.length) {
    if (a[i] === b[j]) {
      middle.push({ kind: 'equal', text: a[i]! });
      i += 1;
      j += 1;
    } else if (lcs[(i + 1) * cols + j]! >= lcs[i * cols + (j + 1)]!) {
      middle.push({ kind: 'del', text: a[i]! });
      i += 1;
    } else {
      middle.push({ kind: 'add', text: b[j]! });
      j += 1;
    }
  }
  while (i < a.length) {
    middle.push({ kind: 'del', text: a[i]! });
    i += 1;
  }
  while (j < b.length) {
    middle.push({ kind: 'add', text: b[j]! });
    j += 1;
  }

  return [...prefix, ...middle, ...suffix];
}

/** 统计新增/删除行数 */
export function diffStat(oldText: string, newText: string): DiffStat {
  return countChanges(toOps(splitLines(oldText), splitLines(newText)));
}

function countChanges(ops: Op[]): DiffStat {
  let added = 0;
  let removed = 0;
  for (const op of ops) {
    if (op.kind === 'add') added += 1;
    else if (op.kind === 'del') removed += 1;
  }
  return { added, removed };
}

/** Keeps untrusted file text on one terminal row and masks quoted config values. */
export function fileDisplayText(text: string): string {
  const plain = stripVTControlCharacters(text)
    .replace(/[\p{Cc}\u2028\u2029\u202a-\u202e\u2066-\u2069]/gu, (char) => char === '\t' ? '    ' : '');
  // Quoted values can contain spaces or be cut off before their closing quote.
  return redactText(plain.replace(
    /((?:api[-_]?key|token|secret|password|passwd|authorization|cookie|private[-_]?key)["']?\s*[:=]\s*)(["'])(?:\\.|(?!\2)[^\\])*(?:\2|$)/gi,
    '$1$2***$2',
  ));
}

function hideContents(path: string, text: string): boolean {
  return /(?:^|[\\/])(?:\.env(?:\..+)?|credentials\.json|id_rsa|id_ed25519)$/i.test(path)
    || /-----BEGIN [A-Z0-9 ]*PRIVATE KEY-----/.test(text);
}

function previewLine(text: string): string {
  // Limit work even for minified files. Keep a lookahead for redaction before clipping.
  const safe = fileDisplayText(text.slice(0, MAX_LINE_CHARS * 2));
  if (safe.length <= MAX_LINE_CHARS && text.length <= MAX_LINE_CHARS * 2) return safe;
  return safe.slice(0, MAX_LINE_CHARS).replace(/[\ud800-\udbff]$/, '') + '…';
}

/** Avoid constructing a full patch for a newly created file. */
export function createWritePreview(original: string, updated: string, path: string): FileChangePreview | undefined {
  if (original === updated) return undefined;
  if (original === '') {
    if (hideContents(path, updated)) return undefined;
    let added = updated.endsWith('\n') ? 0 : 1;
    for (const char of updated) {
      if (char === '\n') added += 1;
    }
    const lines = updated.split(/\r?\n/, MAX_PREVIEW_LINES).slice(0, added)
      .map<FileChangeLine>((text, index) => ({ kind: 'add', newLine: index + 1, text: previewLine(text) }));
    return { path: fileDisplayText(path), added, removed: 0, lines, truncated: added > lines.length };
  }
  // A 2 MiB input can still contain millions of empty lines. Don't allocate a
  // full operation list just for an optional UI preview of such an overwrite.
  if (original.split('\n', MAX_OVERWRITE_LINES + 1).length > MAX_OVERWRITE_LINES ||
      updated.split('\n', MAX_OVERWRITE_LINES + 1).length > MAX_OVERWRITE_LINES) return undefined;
  return createUnifiedDiff(original, updated, path).preview;
}

/**
 * 生成 unified diff 文本。
 * @param filename 展示用文件名（不参与 IO）
 * @param context 每段 hunk 的上下文行数
 */
export function createUnifiedDiff(
  oldText: string,
  newText: string,
  filename = 'file',
  context = 3,
): { patch: string; stat: DiffStat; hasChanges: boolean; preview?: FileChangePreview } {
  const ops = toOps(splitLines(oldText), splitLines(newText));
  const stat = countChanges(ops);
  if (stat.added === 0 && stat.removed === 0) {
    return { patch: '', stat, hasChanges: false };
  }

  // 只保留变更附近 context 行的修改索引，并合并相邻区间
  const ranges: Array<[number, number]> = [];
  ops.forEach((op, idx) => {
    if (op.kind === 'equal') return;
    const from = Math.max(0, idx - context);
    const to = Math.min(ops.length - 1, idx + context);
    const last = ranges[ranges.length - 1];
    if (last && from <= last[1] + 1) last[1] = Math.max(last[1], to);
    else ranges.push([from, to]);
  });

  const lines: string[] = [`--- a/${filename}`, `+++ b/${filename}`];
  const preview: FileChangePreview | undefined = hideContents(filename, oldText) || hideContents(filename, newText) ? undefined : {
    path: fileDisplayText(filename), ...stat, lines: [], truncated: false,
  };
  let oldLine = 1;
  let newLine = 1;
  let cursor = 0;
  let previous = -1;
  let reservedAdditions = Math.min(stat.added, MAX_PREVIEW_LINES / 2);
  for (const [from, to] of ranges) {
    // Only unchanged rows can fall between two hunks.
    oldLine += from - cursor;
    newLine += from - cursor;
    const startOld = oldLine;
    const startNew = newLine;
    const header = lines.length;
    lines.push('');
    for (let k = from; k <= to; k += 1) {
      const op = ops[k]!;
      const prefix = op.kind === 'add' ? '+' : op.kind === 'del' ? '-' : ' ';
      lines.push(`${prefix}${op.text}`);
      // Reserve space for both sides of a large replacement.
      if (op.kind === 'add' && reservedAdditions > 0) reservedAdditions -= 1;
      const limit = MAX_PREVIEW_LINES - reservedAdditions;
      if (preview && preview.lines.length < limit) {
        preview.lines.push({
          kind: op.kind, text: previewLine(op.text),
          ...(op.kind !== 'add' ? { oldLine } : {}),
          ...(op.kind !== 'del' ? { newLine } : {}),
          ...(previous >= 0 && previous + 1 !== k ? { gapBefore: true } : {}),
        });
        previous = k;
      } else if (preview) {
        preview.truncated = true;
      }
      if (op.kind !== 'add') oldLine += 1;
      if (op.kind !== 'del') newLine += 1;
    }
    lines[header] = `@@ -${startOld},${oldLine - startOld} +${startNew},${newLine - startNew} @@`;
    cursor = to + 1;
  }
  return { patch: lines.join('\n'), stat, hasChanges: true, preview };
}
