import { estimateMessagesTokens, estimateTokens, type ChatMessage, type RequestTokenBreakdown } from '@forgex/shared';

type RecordValue = Record<string, unknown>;
function object(value: unknown): RecordValue | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as RecordValue : undefined;
}

/**
 * Model-only projection. Never mutate the original history, tool result, audit or
 * verification evidence. Recompute from messages actually present in each
 * request, so references cannot point to removed/compacted history.
 */
export function projectCodingMessages(messages: readonly ChatMessage[], hashlineAvailable: boolean): ChatMessage[] {
  const reads = new Map<string, { text: string; callId: string; totalLines: unknown; sizeBytes: unknown }>();
  return messages.map(message => {
    if (message.role !== 'tool' || !message.content) return message;
    let payload: RecordValue | undefined;
    try { payload = object(JSON.parse(message.content)); } catch { return message; }
    const data = object(payload?.data);
    if (!payload || payload.ok !== true || !data) return message;
    if (message.name === 'read_file') {
      const next = { ...data };
      let changed = false;
      if (!hashlineAvailable && Array.isArray(next.lineHashes)) {
        delete next.lineHashes;
        changed = true;
      }
      // Keep explicit line/hash pairs and fresh source text when anchors can be used.
      // Do not make the model infer indices or reuse an older anchor reference.
      // A real read still executes. Only deduplicate equal, complete range results;
      // no assumptions about filesystem freshness or commands' side effects.
      if (!hashlineAvailable && payload.truncated !== true && data.truncated !== true &&
          typeof data.path === 'string' && typeof data.content === 'string' &&
          Number.isInteger(data.startLine) && Number.isInteger(data.endLine) && message.tool_call_id) {
        const key = JSON.stringify([data.path, data.startLine, data.endLine]);
        const previous = reads.get(key);
        if (previous && previous.text === data.content && previous.totalLines === data.totalLines && previous.sizeBytes === data.sizeBytes) {
          delete next.content;
          next.contentReference = {
            toolCallId: previous.callId,
            note: 'This fresh read returned exactly the same text for this range. Refer to the earlier read_file result in this request.',
          };
          changed = true;
        } else {
          reads.set(key, { text: data.content, callId: message.tool_call_id, totalLines: data.totalLines, sizeBytes: data.sizeBytes });
        }
      }
      return changed ? { ...message, content: JSON.stringify({ ...payload, data: next }) } : message;
    }
    // The assistant's edit arguments already contain the old/new text. Retain
    // small diffs and a bounded preview of large ones; full result is untouched.
    if ((message.name === 'edit_file' || message.name === 'edit_file_hashline') && payload.truncated !== true && typeof data.diff === 'string' && data.diff.length > 1600) {
      const next = { ...data };
      const chars = Array.from(data.diff);
      if (chars.length <= 1600) return message;
      delete next.diff;
      next.diffPreview = chars.slice(0, 800).join('') + '\n[model-only diff preview; middle omitted]\n' + chars.slice(-400).join('');
      next.diffOmitted = true;
      return { ...message, content: JSON.stringify({ ...payload, data: next }) };
    }
    return message;
  });
}


interface ReadSnapshot {
  index:number;
  batch:number;
  path:string;
  start:number;
  end:number;
  full:boolean;
  text:string;
  callId:string;
  data:RecordValue;
  payload:RecordValue;
}

/** Source-only projection for an isolated local coding step. It never
 * caches a filesystem read or edits a persisted message. Keep the first
 * distinct complete baseline (without stale anchors), the latest full
 * snapshot, and any later uncovered ranges. Earlier identical snapshots
 * or intermediate versions covered by a later full read become references.
 * Results within the same assistant tool batch have no proven read order. */
export function projectSourceHistory(
  messages: readonly ChatMessage[],
  hashlineAvailable: boolean,
  handoff?: {original: string; injected: string; path: string},
  deferInitialHashes = false,
): ChatMessage[] {
  const readOnlyBatches = new Set<number>();
  let lastWrite = -1;
  const snapshots:ReadSnapshot[]=[];
  let batch=0;
  for(let index=0;index<messages.length;index++){
    const message=messages[index]!;
    if (message.role === 'assistant') {
      batch++;
      const calls = message.tool_calls ?? [];
      if (calls.length && calls.every(call => call.function.name === 'read_file')) readOnlyBatches.add(batch);
      if (calls.some(call => ['edit_file','edit_file_hashline','write_file'].includes(call.function.name))) lastWrite = index;
    }
    if(message.role!=='tool'||message.name!=='read_file'||!message.content||!message.tool_call_id)continue;
    let payload:RecordValue|undefined;
    try{payload=object(JSON.parse(message.content));}catch{continue;}
    const data=object(payload?.data);
    if(!payload||payload.ok!==true||payload.truncated===true||!data||data.truncated===true||
      typeof data.path!=='string'||typeof data.content!=='string'||
      typeof data.startLine!=='number'||!Number.isInteger(data.startLine)||data.startLine<1||
      typeof data.endLine!=='number'||!Number.isInteger(data.endLine)||data.endLine<data.startLine)continue;
    // Dispatcher output previews cannot substitute for actual content.
    const rows=data.content.split(/\r?\n/).length;
    if(rows!==data.endLine-data.startLine+1)continue;
    const full=data.startLine===1&&data.totalLines===data.endLine&&
      typeof data.contentHash==='string'&&/^[a-f0-9]{64}$/i.test(data.contentHash);
    snapshots.push({index,batch,path:data.path,start:data.startLine,end:data.endLine,full,text:data.content,callId:message.tool_call_id,data,payload});
  }
  const byPath=new Map<string,ReadSnapshot[]>();
  for(const snapshot of snapshots){
    const list=byPath.get(snapshot.path)??[];
    list.push(snapshot);byPath.set(snapshot.path,list);
  }
  const replacements=new Map<number,RecordValue>();
  for(const list of byPath.values()){
    const baseline=list.find(s=>s.full);
    for(let i=0;i<list.length;i++){
      const old=list[i]!;
      // Within one read-only batch, coalesce only byte-identical complete
      // observations with identical anchors. This assumes no execution order.
      const later=list.slice(i+1).filter(s=>s.batch>old.batch ||
        (readOnlyBatches.has(old.batch) && old.full && s.full &&
          old.text === s.text && old.data.contentHash === s.data.contentHash &&
          JSON.stringify(old.data.lineHashes) === JSON.stringify(s.data.lineHashes)));
      // Only refer to a later visible full snapshot, or identical exact
      // ranges. Keep differing partial reads, and never infer unread lines.
      const successor=later.filter(s=>s.full||
        (s.start===old.start&&s.end===old.end&&s.text===old.text&&s.data.totalLines===old.data.totalLines&&s.data.sizeBytes===old.data.sizeBytes)).at(-1);
      if(!successor)continue;
      // Ensure the reference points to an actual retained source body,
      // not to another projected reference.
      const next={...old.data};
      const keepBaseline=old===baseline&&old.text!==successor.text;
      if(keepBaseline){
        delete next.lineHashes;
        next.historicalBaseline=true;
        next.sourceHistoryNote='Original observed baseline for preserving behavior, NOT current source or valid edit anchors. Use later read results for edits.';
      }else{
        delete next.content;delete next.lineHashes;
        next.supersededSource={toolCallId:successor.callId,note:'Historical read body omitted; a later observed source snapshot is present in this request. Use the latest applicable read, not this old snapshot, for edits.'};
      }
      replacements.set(old.index,{...old.payload,data:next});
    }
  }
  // References are only hints; if the selected later read was itself
  // projected, retain the older body instead of emitting a dangling chain.
  const snapshotById=new Map(snapshots.map(s=>[s.callId,s]));
  for(const [index,payload] of replacements){
    const data=object(payload.data);
    const ref=object(data?.supersededSource);
    const target=typeof ref?.toolCallId==='string'?snapshotById.get(ref.toolCallId):undefined;
    if(target&&replacements.has(target.index))replacements.delete(index);
  }
  const retained = snapshots.filter(s => s.full && !replacements.has(s.index));
  const projected = messages.map((message, index) => {
    const replacement = replacements.get(index);
    if (replacement) return {...message, content: JSON.stringify(replacement)};
    // Match only the exact runtime-owned injection, never parse a marker
    // supplied by a user or repository. Restore it if compaction drops the read.
    if (handoff && message.role === 'user' && message.content === handoff.injected) {
      const read = retained.find(s => s.path === handoff.path && s.index > index);
      if (read) return {...message, content: handoff.original};
    }
    if (message.role !== 'assistant' || !message.tool_calls?.length) return message;
    const calls = message.tool_calls.map(call => {
      if (call.function.name !== 'edit_file' || call.function.arguments.length < 512) return call;
      const resultIndex = messages.findIndex(m => m.role === 'tool' && m.name === 'edit_file' && m.tool_call_id === call.id);
      if (resultIndex <= index) return call;
      try {
        const result = object(JSON.parse(messages[resultIndex]!.content ?? ''));
        const data = object(result?.data);
        if (result?.ok !== true || result.truncated || !data || data.changed !== true) return call;
        const read = retained.find(s => s.index > resultIndex && s.path === data.path && s.data.contentHash === data.contentHash);
        if (!read) return call;
        const summary = JSON.stringify({path: read.path, historicalEdit: 'Applied. Full resulting source in read_file ' + read.callId});
        if (summary.length >= call.function.arguments.length) return call;
        return {...call, function: {...call.function, arguments: summary}};
      } catch {
        return call;
      }
    });
    return {...message, tool_calls: calls};
  });
  // Do not use older-reference deduplication here; latest read bodies and
  // explicit anchors must stay visible. Apply only existing diff projection
  // and remove irrelevant hashes when hashline is unavailable.
  // An initial large full read supports exact replacement on its own.
  // A later read (including the same full range) can request anchors.
  const deferred = new Set<number>();
  if (deferInitialHashes && hashlineAvailable && lastWrite < 0) {
    for (const reads of byPath.values()) {
      const first = reads[0];
      if (first?.full && Array.isArray(first.data.lineHashes) && first.data.lineHashes.length > 32) {
        deferred.add(first.index);
      }
    }
  }
  return projected.map((message,index)=>{
    if(message.name==='read_file'){
      if((hashlineAvailable && index > lastWrite && !deferred.has(index))||!message.content)return message;
      let payload:RecordValue|undefined;
      try{payload=object(JSON.parse(message.content));}catch{return message;}
      const data=object(payload?.data);
      if(!payload||payload.ok!==true||!data)return message;
      const next={...data};delete next.lineHashes;
      if (deferred.has(index) && typeof next.content === 'string') {
        next.anchorNote = 'Complete source for edit_file. Only if exact matching is difficult, read the needed range for explicit line hashes.';
      }
      if (index < lastWrite && typeof next.content === 'string') {
        next.sourceHistoryNote = 'Pre-write observation. Do not reuse anchors or assume unchanged content.';
      }
      return {...message,content:JSON.stringify({...payload,data:next})};
    }
    return projectCodingMessages([message],hashlineAvailable)[0]!;
  });
}

/** Additive local estimates, not provider-reported component token counts. */
export function measureRequest(messages: readonly ChatMessage[], tools: readonly unknown[], originalMessages: readonly ChatMessage[] = messages): RequestTokenBreakdown {
  const parts = { system: 0, user: 0, assistant: 0, toolResults: 0, other: 0, toolSchemas: estimateTokens(JSON.stringify(tools)) };
  for (const message of messages) {
    const count = estimateMessagesTokens([message]);
    const key = message.role === 'system' ? 'system' : message.role === 'user' ? 'user' : message.role === 'assistant' ? 'assistant' : message.role === 'tool' ? 'toolResults' : 'other';
    parts[key] += count;
  }
  const estimatedInput = Object.values(parts).reduce((a,b)=>a+b,0);
  return { ...parts, estimatedInput, projectedSavings: Math.max(0, estimateMessagesTokens(originalMessages) + parts.toolSchemas - estimatedInput) };
}

/** Per-turn high-water calibration, never decreases the initial safety margin. */
export function calibratePromptFactor(previous: number, estimated: number, actual: number): number {
  if (!Number.isFinite(estimated) || estimated <= 0 || !Number.isFinite(actual) || actual <= 0) return previous;
  return Math.max(previous, 1.15, actual / estimated * 1.1);
}
