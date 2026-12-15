import { describe, expect, it } from 'vitest';
import type { ChatMessage } from '@forgex/shared';
import { projectCodingMessages, projectSourceHistory, measureRequest, calibratePromptFactor } from '../src/context/request-projection.js';
import { ContextManager } from '../src/context/context-manager.js';

const read = (id: string, content: string, truncated = false): ChatMessage => ({
  role:'tool',name:'read_file',tool_call_id:id,
  content:JSON.stringify({ok:true,summary:'read',truncated,data:{path:'src/a.ts',startLine:1,endLine:2,totalLines:2,sizeBytes:content.length,content,lineHashes:[{line:1,hash:'abcd'}]}})
});
const data = (m: ChatMessage) => JSON.parse(m.content!).data;
describe('model-only context projection',()=>{
  it('removes hashes only when hashline is unavailable and keeps original evidence',()=>{
    const m=read('a','first\nsecond');
    expect(data(projectCodingMessages([m],false)[0]!).lineHashes).toBeUndefined();
    expect(data(m).lineHashes).toHaveLength(1);
    expect(data(projectCodingMessages([m],true)[0]!).lineHashes).toEqual([{line:1,hash:'abcd'}]);
    expect(data(projectCodingMessages([m,read('b','first\nsecond')],true)[1]!).content).toBe('first\nsecond');
  });
  it('references only an identical full range still visible in this request',()=>{
    const a=read('a','first\nsecond'),b=read('b','first\nsecond'),changed=read('c','first\nthird');
    const r=projectCodingMessages([a,b,changed],false);
    expect(data(r[0]!).content).toBe('first\nsecond');
    expect(data(r[1]!).contentReference.toolCallId).toBe('a');
    expect(data(r[1]!).content).toBeUndefined();
    expect(data(r[2]!).content).toBe('first\nthird');
    expect(data(projectCodingMessages([b],false)[0]!).content).toBe('first\nsecond');
    expect(data(projectCodingMessages([a,read('x','first\nsecond',true)],false)[1]!).content).toBe('first\nsecond');
  });
  it('preserves errors, IDs, small diffs and original large diff',()=>{
    const error:ChatMessage={role:'tool',name:'read_file',tool_call_id:'err',content:JSON.stringify({ok:false,error:{code:'DENIED'}})};
    const edit:ChatMessage={role:'tool',name:'edit_file',tool_call_id:'edit',content:JSON.stringify({ok:true,data:{changed:true,diff:'a'.repeat(4000)}})};
    const projected=projectCodingMessages([error,edit],false);
    expect(projected[0]).toEqual(error);
    expect(projected[1]!.tool_call_id).toBe('edit');
    expect(data(projected[1]!).diffOmitted).toBe(true);
    expect(data(edit).diff).toHaveLength(4000);
    expect(measureRequest(projected,[],[error,edit]).projectedSavings).toBeGreaterThan(0);
  });
  it('checks projected input before destructively compacting original history',()=>{
    const manager = new ContextManager({systemPrompt:'system',contextWindow:2048,maxOutputTokens:256,safetyMarginTokens:128});
    const msg = read('a','small source');
    const original=JSON.parse(msg.content!);
    original.data.lineHashes=Array.from({length:400},(_,line)=>({line,hash:'123456789012'}));
    msg.content=JSON.stringify(original);
    manager.appendAll([{role:'user',content:'read'},msg]);
    expect(manager.needsCompaction()).toBe(true);
    const request={projectMessages:(messages: readonly ChatMessage[])=>projectCodingMessages(messages,false),estimateFactor:1.15};
    expect(manager.needsCompaction(request)).toBe(false);
    expect(manager.build(request).compressed).toBe(false);
    expect(data(manager.raw[1]!).lineHashes).toHaveLength(400);
  });
  it('calibrates up against observed actual usage, not down',()=>{
    expect(calibratePromptFactor(1.15,100,180)).toBeCloseTo(1.98);
    expect(calibratePromptFactor(1.98,100,80)).toBe(1.98);
    expect(calibratePromptFactor(1.15,0,180)).toBe(1.15);
  });
});

describe('scoped source version projection',()=>{
  const assistant:ChatMessage={role:'assistant',content:''};
  const full=(id:string,content:string):ChatMessage=>{
    const m=read(id,content);
    const p=JSON.parse(m.content!);p.data.contentHash='a'.repeat(64);
    return {...m,content:JSON.stringify(p)};
  };
  it('retains original distinct baseline and latest read with anchors; omits middle versions',()=>{
    const a=full('a','first\nsecond'),b=full('b','first\nthird'),z=full('z','last\nthird');
    const input=[assistant,a,assistant,b,assistant,z];
    const output=projectSourceHistory(input,true);
    expect(data(output[1]!).content).toBe('first\nsecond');
    expect(data(output[1]!).historicalBaseline).toBe(true);
    expect(data(output[1]!).lineHashes).toBeUndefined();
    expect(data(output[3]!).content).toBeUndefined();
    expect(data(output[3]!).supersededSource.toolCallId).toBe('z');
    expect(data(output[5]!).content).toBe('last\nthird');
    expect(data(output[5]!).lineHashes).toEqual(data(z).lineHashes);
    expect(data(b).content).toBe('first\nthird');
  });
  it('deduplicates identical snapshots toward latest, keeps distinct partial reads and same-batch results',()=>{
    const a=full('a','first\nsecond'),b=full('b','first\nsecond');
    const result=projectSourceHistory([assistant,a,assistant,b],true);
    expect(data(result[1]!).content).toBeUndefined();
    expect(data(result[3]!).content).toBe('first\nsecond');
    expect(data(projectSourceHistory([assistant,a,b],true)[1]!).content).toBe('first\nsecond');
    const partial=read('p','first\nchanged',true);
    expect(data(projectSourceHistory([assistant,a,assistant,partial],true)[1]!).content).toBe('first\nsecond');
    expect(data(projectSourceHistory([assistant,a,assistant,partial],true)[3]!).content).toBe('first\nchanged');
    const single=projectSourceHistory([assistant,b],true);
    expect(data(single[1]!).content).toBe('first\nsecond');
  });
  it('reduces estimated tokens without changing protocol roles or raw history',()=>{
    const big='x'.repeat(2000)+'\n'+'y'.repeat(2000);
    const a=full('a',big),b=full('b',big);
    const input=[assistant,a,assistant,b];
    const output=projectSourceHistory(input,false);
    expect(measureRequest(output,[],input).projectedSavings).toBeGreaterThan(0);
    expect(output.map(m=>m.role)).toEqual(input.map(m=>m.role));
    expect(output[1]!.tool_call_id).toBe('a');
    expect(data(a).content).toBe(big);
  });
});
