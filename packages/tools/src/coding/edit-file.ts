/**
 * edit_file：精确文本替换（类似 Claude Code 的 Edit 工具）。
 *
 * 为什么不用"整文件覆盖"：
 *  - 整文件覆盖容易让模型丢失未读内容，且 diff 噪声大；
 *  - 精确替换要求 oldText 唯一存在，可显著降低误改风险。
 *
 * 安全：
 *  - 路径经 WorkspaceGuard 的 write 模式解析（含受保护目录检查）；
 *  - 修改前生成 unified diff 并返回，供 UI 展示与审计留痕；
 *  - 原子写入，避免半截文件。
 */
import { z } from 'zod';
import { createHash } from 'node:crypto';
import type { JsonValue, ToolContext, ToolDefinition, ToolOutcome } from '@forgex/shared';
import { createUnifiedDiff } from '@forgex/shared';
import { errorToOutcome, fileChangeOk, toolError, toolOk } from '../tool-result.js';
import { atomicWriteText, readWholeText, toWorkspaceRelative } from './fs-utils.js';

const MAX_BATCH_EDITS = 32;
const MAX_BATCH_INPUT_BYTES = 512 * 1024;
const batchEditSchema = z.object({
  oldText: z.string().min(1).describe('从同一原始文件版本复制的唯一原文（含缩进）'),
  newText: z.string().describe('替换文本，空字符串表示删除'),
}).strict();

const inputSchema = z.object({
  path: z.string().min(1).describe('相对于工作区的文件路径'),
  oldText: z.string().min(1).optional().describe('单次编辑模式：要被替换的唯一原文（含缩进）'),
  newText: z.string().optional().describe('单次编辑模式：替换文本；空字符串表示删除'),
  replaceAll: z.boolean().optional().describe('仅单次编辑模式：是否全部替换，默认 false'),
  edits: z.array(batchEditSchema).min(1).max(MAX_BATCH_EDITS).optional().describe('批量模式：同一文件原始快照上的 1–32 个独立、唯一且不重叠的精确替换。与顶层 oldText/newText/replaceAll 互斥；全部匹配才一次写入。'),
}).superRefine((input,ctx)=>{
  const invalid=input.edits!==undefined
    ? input.oldText!==undefined||input.newText!==undefined||input.replaceAll!==undefined
    : input.oldText===undefined||input.newText===undefined;
  if(invalid)ctx.addIssue({code:z.ZodIssueCode.custom,message:'提供 oldText + newText（可选 replaceAll），或者只提供 edits 数组；两种模式不能混用。'});
});

type Input = z.infer<typeof inputSchema>;

const MAX_EDIT_BYTES = 2 * 1024 * 1024;

export function createEditFileTool(): ToolDefinition<Input> {
  return {
    name: 'edit_file',
    description:
      '在工作区内精确修改一个文本文件。单处用 oldText/newText；同一文件有多处独立修改时，优先一次传 edits:[{oldText,newText},...]。' +
      '批量编辑基于同一原始快照，所有匹配必须唯一且互不重叠；任何匹配失败都不写入。不要混用两种参数。' +
      '返回统一 diff。单处模式支持 replaceAll=true。',
    parameters: inputSchema as unknown as ToolDefinition<Input>['parameters'],
    // 注意：具体是否允许写入由 PolicyEngine 判定，这里声明风险等级
    riskLevel: 'write',
    timeoutMs: 15_000,
    maxOutputBytes: 200 * 1024,
    tags: ['coding', 'write'],
    getResourceAccess: (input) => [{ resource: input.path, mode: 'write' }],
    async execute(input: Input, ctx: ToolContext): Promise<ToolOutcome<JsonValue>> {
      try {
        // Registry also validates; direct tool callers must obey the same contract.
        const parsed=inputSchema.safeParse(input);
        if(!parsed.success)return toolError('TOOL_INVALID_INPUT',parsed.error.issues.map(i=>i.message).join('; '));
        input=parsed.data;
        const absPath = await ctx.workspace.resolve(input.path, 'write', ctx.cwd);
        const original = await readWholeText(absPath, MAX_EDIT_BYTES);
        if(input.edits)return await executeBatch(input,original,absPath,ctx);

        const oldText=input.oldText!;
        const newText=input.newText!;
        const adapted = adaptLineEndings(original, oldText, newText);
        const occurrences = countOccurrences(original, adapted.oldText);

        if (occurrences === 0) {
          return toolError(
            'TOOL_FAILED',
            'oldText 在文件中不存在。未写入文件。请按返回的候选行号小范围 read_file，原样复制原文或使用已授权的 edit_file_hashline；不要猜测或重复相同参数。',
            { details: missingTextDetails(toWorkspaceRelative(ctx.workspaceRoot, absPath), original, oldText) },
          );
        }
        if (occurrences > 1 && !input.replaceAll) {
          return toolError(
            'TOOL_FAILED',
            `oldText 在文件中出现 ${occurrences} 次。请提供更长的上下文使其唯一，或设置 replaceAll=true。`,
            { details: { path: input.path, occurrences } },
          );
        }

        const updated = input.replaceAll
          ? original.split(adapted.oldText).join(adapted.newText)
          : original.replace(adapted.oldText, () => adapted.newText);

        if (updated === original) {
          const persisted = await readWholeText(absPath, MAX_EDIT_BYTES);
          return toolOk('新旧内容相同，未修改文件', {
            path: toWorkspaceRelative(ctx.workspaceRoot, absPath),
            changed: false,
            contentHash: hashContent(persisted),
            replacements: 0,
          });
        }

        const rel = toWorkspaceRelative(ctx.workspaceRoot, absPath);
        const diff = createUnifiedDiff(original, updated, rel);
        const bytesWritten = await atomicWriteText(absPath, updated);
        const persisted = await readWholeText(absPath, MAX_EDIT_BYTES);

        return fileChangeOk(
          `已修改 ${rel}：+${diff.stat.added} -${diff.stat.removed} 行` +
            (input.replaceAll && occurrences > 1 ? `（${occurrences} 处）` : ''),
          {
            path: rel,
            changed: true,
            contentHash: hashContent(persisted),
            replacements: input.replaceAll ? occurrences : 1,
            added: diff.stat.added,
            removed: diff.stat.removed,
            diff: diff.patch,
            bytesWritten,
          },
          diff.preview,
        );
      } catch (err) {
        return errorToOutcome(err);
      }
    },
  };
}


/** All matches use the same original snapshot. No fuzzy match, sequential
 * replacement, partial write or cross-file transaction. */
async function executeBatch(input:Input,original:string,absPath:string,ctx:ToolContext):Promise<ToolOutcome<JsonValue>> {
  const edits=input.edits!;
  const rel=toWorkspaceRelative(ctx.workspaceRoot,absPath);
  const refused=(reason:string,details:Record<string,JsonValue>={})=>toolError('TOOL_FAILED',
    '批量精确编辑未写入文件：'+reason,{details:{path:rel,...details}});
  const inputBytes=edits.reduce((sum,e)=>sum+Buffer.byteLength(e.oldText,'utf8')+Buffer.byteLength(e.newText,'utf8'),0);
  if(inputBytes>MAX_BATCH_INPUT_BYTES)return refused('编辑文本总量超过 512 KiB 上限。');
  const ranges:Array<{start:number;end:number;text:string;index:number}>=[];
  const crlfOnly=original.includes('\r\n')&&!original.replace(/\r\n/g,'').includes('\n')&&!original.replace(/\r\n/g,'').includes('\r');
  for(const [index,edit] of edits.entries()){
    const adapted=adaptLineEndings(original,edit.oldText,edit.newText);
    const start=original.indexOf(adapted.oldText);
    if(start<0)return refused('第 '+(index+1)+' 项 oldText 不存在；重新读取候选位置。',{editIndex:index+1,...missingTextDetails(rel,original,edit.oldText)});
    // Search from start+1 to reject even overlapping occurrences (e.g. aa in aaa).
    if(original.indexOf(adapted.oldText,start+1)>=0)return refused('第 '+(index+1)+' 项 oldText 不唯一；提供更长的精确原文。',{editIndex:index+1});
    ranges.push({start,end:start+adapted.oldText.length,text:crlfOnly?adapted.newText.replace(/\r?\n/g,'\r\n'):adapted.newText,index});
  }
  ranges.sort((a,b)=>a.start-b.start);
  for(let i=1;i<ranges.length;i++){
    const prev=ranges[i-1]!,next=ranges[i]!;
    if(prev.end>next.start)return refused('编辑范围重叠；合并重叠修改后重试。',{editIndices:[prev.index+1,next.index+1]});
  }
  let cursor=0;
  const chunks:string[]=[];
  for(const range of ranges){
    chunks.push(original.slice(cursor,range.start),range.text);
    cursor=range.end;
  }
  chunks.push(original.slice(cursor));
  const updated=chunks.join('');
  if(Buffer.byteLength(updated,'utf8')>MAX_EDIT_BYTES)return refused('修改结果超过 2 MiB 文件上限。');
  if(ctx.signal.aborted)return refused('已取消。');
  // Detect external changes before writing; this is a best-effort stale
  // snapshot check, not OS-level compare-and-swap against other processes.
  if(await readWholeText(absPath,MAX_EDIT_BYTES)!==original)return refused('文件在校验期间发生变化，请重新读取。');
  if(ctx.signal.aborted)return refused('已取消。');
  if(updated===original)return toolOk('批量编辑无实际变更',{path:rel,changed:false,contentHash:hashContent(original),replacements:0,batch:true,editCount:edits.length});
  const diff=createUnifiedDiff(original,updated,rel);
  if(ctx.signal.aborted)return refused('已取消。');
  const bytesWritten=await atomicWriteText(absPath,updated);
  // Do not claim a confirmed revision if post-write verification fails.
  let persisted:string;
  try{persisted=await readWholeText(absPath,MAX_EDIT_BYTES);}catch{
    return {ok:false,summary:'批量写入后无法确认文件内容',error:{code:'TOOL_FAILED',message:'批量写入后无法确认文件内容；请读取当前文件，不要盲目重试。',outcomeUnknown:true,details:{path:rel}}};
  }
  if(persisted!==updated)return {ok:false,summary:'批量写入后文件内容发生变化',error:{code:'TOOL_FAILED',message:'批量写入后文件内容发生变化；请读取当前文件，不要盲目重试。',outcomeUnknown:true,details:{path:rel}}};
  return fileChangeOk('已批量修改 '+rel+'：'+edits.length+' 项，+'+diff.stat.added+' -'+diff.stat.removed+' 行',{
    path:rel,changed:true,contentHash:hashContent(persisted),replacements:edits.length,batch:true,editCount:edits.length,
    added:diff.stat.added,removed:diff.stat.removed,diff:diff.patch,bytesWritten,
  },diff.preview);
}

function hashContent(content: string): string {
  return createHash('sha256').update(content.replace(/\r\n?/g, '\n'), 'utf8').digest('hex');
}

/** 统计不重叠出现次数 */
function countOccurrences(haystack: string, needle: string): number {
  if (needle.length === 0) return 0;
  let count = 0;
  let from = 0;
  for (;;) {
    const idx = haystack.indexOf(needle, from);
    if (idx === -1) return count;
    count += 1;
    from = idx + needle.length;
  }
}

/**
 * 适配 CRLF 文件：模型给出的 oldText 通常使用 \n，
 * 若原文件为 CRLF 且直接匹配失败，则双方都转换为 CRLF 再尝试。
 */
function adaptLineEndings(
  original: string,
  oldText: string,
  newText: string,
): { oldText: string; newText: string } {
  if (countOccurrences(original, oldText) > 0 || !original.includes('\r\n')) {
    return { oldText, newText };
  }
  const oldCrlf = oldText.replace(/\r?\n/g, '\r\n');
  if (countOccurrences(original, oldCrlf) > 0) {
    return { oldText: oldCrlf, newText: newText.replace(/\r?\n/g, '\r\n') };
  }
  return { oldText, newText };
}

/** Suggest bounded line positions only; never fuzzy-write or expose new source text. */
function missingTextDetails(path: string, original: string, oldText: string) {
  // Candidates are navigation hints only. Never use them to authorize or
  // perform a replacement, and never return file bodies via write errors.
  const lines = original.split(/\r\n|\n|\r/);
  const requested = oldText.split(/\r\n|\n|\r/);
  const anchors = requested.slice(0, 64).map((text,index) => ({text:text.trim(),index}))
    .filter(anchor => anchor.text.length >= 4)
    .sort((a,b) => b.text.length - a.text.length).slice(0, 3);
  const first = requested.findIndex(line => line.trim().length > 0);
  if (first >= 0 && !anchors.some(anchor => anchor.index === first)) {
    anchors.push({text:requested[first]!.trim(),index:first});
  }
  const votes = new Map<number,number>();
  for (const anchor of anchors) {
    let hits = 0;
    for (let i = 0; i < lines.length && hits < 10; i++) {
      if (!lines[i]!.includes(anchor.text)) continue;
      const start = Math.max(1, i + 1 - anchor.index);
      votes.set(start, (votes.get(start) ?? 0) + 1);
      hits++;
    }
  }
  const candidateLines = [...votes.keys()].sort((a,b) => votes.get(b)! - votes.get(a)! || a - b).slice(0,5);
  const best = candidateLines[0];
  return {
    path, mismatch:'old_text_missing', candidateLines,
    ...(best ? {suggestedRead:{path,offset:Math.max(1,best-3),limit:Math.min(80,requested.length+6)}} : {}),
  };
}
