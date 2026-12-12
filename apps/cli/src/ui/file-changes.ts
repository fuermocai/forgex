import { stderr } from 'node:process';
import type { FileChangePreview } from '@forgex/shared';
import type { ForgeRuntime } from '../runtime/create-runtime.js';

interface DisplayRow {
  tone: 'add' | 'del' | 'equal' | 'header';
  text: string;
}

/** Ink and plain output share the same two line-number columns and signs. */
export function fileChangeRows(changes: FileChangePreview[], includeHeader = true): DisplayRow[] {
  const rows: DisplayRow[] = [];
  for (const change of changes) {
    if (includeHeader) {
      rows.push({ tone: 'header', text: `${change.path}  +${change.added} -${change.removed}` });
    }
    const width = Math.max(2, ...change.lines.map((line) => String(Math.max(line.oldLine ?? 0, line.newLine ?? 0)).length));
    for (const line of change.lines) {
      if (line.gapBefore) rows.push({ tone: 'equal', text: '  ⋯' });
      const before = String(line.oldLine ?? '').padStart(width);
      const after = String(line.newLine ?? '').padStart(width);
      const sign = line.kind === 'add' ? '+' : line.kind === 'del' ? '-' : ' ';
      rows.push({ tone: line.kind, text: `${before} ${after} ${sign} ${line.text}` });
    }
    if (change.truncated) rows.push({ tone: 'equal', text: '  … 仅显示部分改动' });
  }
  return rows;
}

/** Plain output deliberately contains no ANSI styling. */
export function formatFileChanges(changes: FileChangePreview[], includeHeader = true): string {
  return fileChangeRows(changes, includeHeader).map((row) => `    ${row.text}\n`).join('');
}

/** Subscribes to the actual execution runtime, including isolated worktree runs. */
export function watchTaskFileChanges(
  events: ForgeRuntime['agent']['events'],
  json: boolean,
  onFileChanges?: (changes: FileChangePreview[]) => void,
): (() => void) | undefined {
  if (json && !onFileChanges) return undefined;
  return events.on((event) => {
    if (event.type !== 'tool:end' || !event.result.ok || !event.fileChanges?.length) return;
    if (onFileChanges) onFileChanges(event.fileChanges);
    else stderr.write(formatFileChanges(event.fileChanges));
  });
}
