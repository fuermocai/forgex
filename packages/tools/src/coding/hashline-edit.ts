import { createHash } from 'node:crypto';
import { z } from 'zod';
import type { JsonValue, ToolContext, ToolDefinition, ToolOutcome } from '@forgex/shared';
import { createUnifiedDiff } from '@forgex/shared';
import { errorToOutcome, fileChangeOk, toolError, toolOk } from '../tool-result.js';
import { atomicWriteText, readWholeText, toWorkspaceRelative } from './fs-utils.js';

const inputSchema = z.object({
  path: z.string().min(1),
  line: z.number().int().min(1).describe('First line, 1-based'),
  lineHash: z.string().regex(/^[a-f0-9]{12}$/).describe('Exact hash of first line from read_file'),
  followingHashes: z.array(z.string().regex(/^[a-f0-9]{12}$/)).max(199).optional().describe('Hashes of each subsequent consecutive line to replace, in order. Omit for single line.'),
  newText: z.string().describe('Replacement text without final newline; multiline requires followingHashes (empty array allowed for expanding one line)'),
}).strict().refine(value => value.followingHashes !== undefined || !/[\r\n]/.test(value.newText), 'Multiline replacement requires followingHashes');

type Input = z.infer<typeof inputSchema>;
const MAX_EDIT_BYTES = 2 * 1024 * 1024;

export function createHashlineEditTool(): ToolDefinition<Input> {
  return {
    name: 'edit_file_hashline',
    description: 'Fallback when exact edit_file is difficult: replace one line or a contiguous range using fresh exact hashes from read_file. Supply line and lineHash, plus followingHashes for every subsequent line in the range. For multiline replacement provide followingHashes (empty array to expand one line). Stale anchors fail before writing; no fuzzy matching.',
    parameters: inputSchema as unknown as ToolDefinition<Input>['parameters'],
    riskLevel: 'write',
    timeoutMs: 15_000,
    maxOutputBytes: 200 * 1024,
    tags: ['coding', 'write'],
    getResourceAccess: (input) => [{ resource: input.path, mode: 'write' }],
    async execute(input: Input, ctx: ToolContext): Promise<ToolOutcome<JsonValue>> {
      try {
        const absPath = await ctx.workspace.resolve(input.path, 'write', ctx.cwd);
        const original = await readWholeText(absPath, MAX_EDIT_BYTES);
        const lines = splitLinesPreservingEndings(original);
        const index = input.line - 1;
        const expected = [input.lineHash, ...(input.followingHashes ?? [])];
        const end = index + expected.length;
        const range = lines.slice(index,end);
        if (range.length !== expected.length || range.some((line,i) => hashLine(line.text) !== expected[i])) {
          return toolError('TOOL_FAILED', 'Hashline anchor is stale or does not match. Read the current range and retry.', {
            details: {
              path: toWorkspaceRelative(ctx.workspaceRoot, absPath), mismatch: 'stale_hashline',
              line: input.line, offset: input.line, limit: expected.length,
              suggestedRead: {offset: Math.min(input.line, Math.max(1,lines.length)), limit: expected.length},
            },
          });
        }
        if (input.followingHashes === undefined && /[\r\n]/.test(input.newText)) {
          return toolError('TOOL_INVALID_INPUT','Multiline replacement requires followingHashes');
        }
        // Preserve existing separators for unchanged line counts, and the final
        // original separator for changed counts (including EOF without newline).
        const replacement = input.newText.split(/\r\n|\n|\r/);
        const separator = range.find(line=>line.ending)?.ending ?? lines.find(line=>line.ending)?.ending ?? '\n';
        const lastEnding = range.at(-1)!.ending;
        const updatedLines = replacement.map((text,i)=>({
          text,
          ending: i===replacement.length-1 ? lastEnding :
            replacement.length===range.length ? range[i]!.ending : separator,
        }));
        const updated = [...lines.slice(0,index),...updatedLines,...lines.slice(end)].map(line=>line.text+line.ending).join('');
        if (Buffer.byteLength(updated,'utf8') > MAX_EDIT_BYTES) return toolError('TOOL_FAILED','Edited file exceeds size limit');
        // Reject an external change observed before the atomic write.
        if (await readWholeText(absPath, MAX_EDIT_BYTES) !== original) return toolError('TOOL_FAILED','File changed during edit; read again');
        if (updated === original) return toolOk('Range is unchanged', { path: toWorkspaceRelative(ctx.workspaceRoot,absPath), changed: false, contentHash: hashContent(original) });

        const rel = toWorkspaceRelative(ctx.workspaceRoot, absPath);
        const diff = createUnifiedDiff(original, updated, rel);
        const bytesWritten = await atomicWriteText(absPath, updated);
        return fileChangeOk(`Updated ${rel}`, {
          path: rel,
          line: input.line,
          endLine: input.line+expected.length-1,
          changed: true,
          contentHash: hashContent(await readWholeText(absPath, MAX_EDIT_BYTES)),
          added: diff.stat.added,
          removed: diff.stat.removed,
          diff: diff.patch,
          bytesWritten,
        }, diff.preview);
      } catch (error) {
        return errorToOutcome(error);
      }
    },
  };
}

function splitLinesPreservingEndings(content: string): Array<{ text: string; ending: string }> {
  const lines: Array<{ text: string; ending: string }> = [];
  const lineEnding = /\r\n|\n|\r/g;
  let start = 0;
  let match: RegExpExecArray | null;
  while ((match = lineEnding.exec(content)) !== null) {
    lines.push({ text: content.slice(start, match.index), ending: match[0] });
    start = match.index + match[0].length;
  }
  lines.push({ text: content.slice(start), ending: '' });
  return lines;
}

function hashLine(line: string): string {
  return createHash('sha256').update(line, 'utf8').digest('hex').slice(0, 12);
}

function hashContent(content: string): string {
  return createHash('sha256').update(content.replace(/\r\n?/g, '\n'), 'utf8').digest('hex');
}
