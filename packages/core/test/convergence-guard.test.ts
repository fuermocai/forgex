import { describe, expect, it } from 'vitest';
import type { ToolCall, ToolResult, ChatMessage } from '@forgex/shared';
import { ConvergenceGuard } from '../src/agent/convergence-guard.js';

const call=(name:string,id=name):ToolCall=>({id,type:'function',function:{name,arguments:'{}'}});
const result=(data:ToolResult['data'],extra:Partial<ToolResult>={}):ToolResult=>({ok:true,summary:'ok',data,truncated:false,durationMs:1,bytes:1,auditId:'test',executionState:'completed',...extra});
const edit=call('edit_file');
const test=call('run_command','test');
const commands=[{program:'node',args:['test.js']}];
const testResult=(exitCode=0)=>result({program:'node',args:['test.js'],cwd:'.',exitCode});
const write=(hash:string)=>result({path:'a.ts',contentHash:hash.repeat(64),changed:true});

describe('compact convergence guard',()=>{
  it('reserves a closing turn once when a plan owns the test', () => {
    for (const checkpoint of [false,true]) {
      const guard = new ConvergenceGuard(commands,'plan',checkpoint);
      expect(guard.checkWrites([edit],23911,21095)).toBeUndefined();
      expect(guard.checkWrites([edit],22000,21095)).toMatchObject({reason:'verification_budget',reservedTokens:22119});
    }
    expect(new ConvergenceGuard(commands).checkWrites([edit],23911,21095)?.reservedTokens).toBe(43214);
  });

  it('invalidates projected checkpoint instructions after an attempted write', () => {
    const guard = new ConvergenceGuard(commands,'plan',true);
    guard.observeRuntimeTest('first',testResult());
    guard.observe([edit],[]);
    const msg: ChatMessage = {role:'tool',tool_call_id:'first',content:'{"ok":true}'};
    expect(guard.project([msg])[0]?.content).toContain('invalidated');
  });
  it('reserves approximate budget before write but does not block read/test',()=>{
    const g=new ConvergenceGuard(commands);
    expect(g.checkWrites([edit],5000,4000)?.reason).toBe('verification_budget');
    expect(g.checkWrites([test],100,4000)).toBeUndefined();
    expect(g.checkWrites([edit],10000,4000)).toBeUndefined();
  });
  it('does not reserve model tokens for a deterministic external test gate',()=>{
    const g=new ConvergenceGuard(commands,true);
    expect(g.checkWrites([edit],10,4000)).toBeUndefined();
  });
  it('records only actual configured completed root foreground test evidence and leaves original messages intact',()=>{
    const g=new ConvergenceGuard(commands);
    g.observe([edit],[write('a')]);
    expect(g.observe([test],[result({program:'node',args:['other.js'],cwd:'.',exitCode:0})]).some(x=>x.kind==='checkpoint')).toBe(false);
    g.observe([edit],[write('b')]);
    expect(g.observe([test],[{...testResult(),truncated:true}]).some(x=>x.kind==='checkpoint')).toBe(false);
    g.observe([edit],[write('c')]);
    const checkpoint=g.observe([test],[testResult()])[0]!;
    expect(checkpoint.kind).toBe('checkpoint');
    expect(checkpoint.observedFileCount).toBe(1);
    expect(checkpoint.fingerprint).toMatch(/^[0-9a-f]{64}$/);
    const msg:ChatMessage={role:'tool',name:'run_command',tool_call_id:'test',content:'{"ok":true}'};
    expect(g.project([msg])[0]!.content).toContain('verificationHint');
    expect(msg.content).toBe('{"ok":true}');
  });
  it('invalidates evidence on subsequent edits and bounds repeated passing revisions',()=>{
    const g=new ConvergenceGuard(commands);
    g.observe([edit],[write('a')]);
    expect(g.observe([test],[testResult()])[0]!.passingRevisions).toBe(1);
    expect(g.observe([test],[testResult()])[0]!.passingRevisions).toBe(1);
    expect(g.checkWrites([edit],100000,1000)).toBeUndefined();
    expect(g.observe([edit],[write('b')])[0]!.kind).toBe('invalidated');
    expect(g.observe([test],[testResult()])[0]!.passingRevisions).toBe(2);
    expect(g.checkWrites([edit],100000,1000)?.reason).toBe('repeated_passing_revision');
    g.observe([test],[testResult(1)]);
    expect(g.checkWrites([edit],100000,1000)).toBeUndefined();
  });
  it('runtime checkpoint is advisory, preserves failed evidence and never blocks merely because two revisions passed',()=>{
    const g=new ConvergenceGuard(commands,false,true);
    g.observe([edit],[write('a')]);
    expect(g.observeRuntimeTest('edit',testResult(1))?.kind).toBe('test_failed');
    const msg:ChatMessage={role:'tool',name:'edit_file',tool_call_id:'edit',content:'{"ok":true}'};
    expect(g.project([msg])[0]!.content).toContain('exited 1');
    expect(g.observeRuntimeTest('edit',testResult())?.kind).toBe('checkpoint');
    g.observe([edit],[write('b')]);
    expect(g.observeRuntimeTest('edit',testResult())?.passingRevisions).toBe(2);
    expect(g.checkWrites([edit],100000,1000)).toBeUndefined();
    expect(g.observeRuntimeTest('edit',{...testResult(),truncated:true})).toBeUndefined();
    expect(g.observeRuntimeTest('edit',{...testResult(),executionState:'outcome_unknown'})).toBeUndefined();
    expect(msg.content).toBe('{"ok":true}');
  });
  it('never treats parallel or background commands as verification',()=>{
    const g=new ConvergenceGuard(commands);
    expect(g.observe([edit,test],[write('a'),testResult()]).some(x=>x.kind==='checkpoint')).toBe(false);
    expect(g.observe([test],[{...testResult(),backgroundTaskId:'bg'}]).some(x=>x.kind==='checkpoint')).toBe(false);
  });
});
