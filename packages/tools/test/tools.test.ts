/**
 * 工具层测试：使用真实文件系统与真实子进程，不使用 mock。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdir, mkdtemp, readFile, rm, writeFile, realpath } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { PolicySettings, ToolContext, ToolOutcome } from '@forgex/shared';
import { createDefaultPolicySettings, WorkspaceGuard } from '@forgex/security';
import {
  createBuiltinTools,
  createEditFileTool,
  createHashlineEditTool,
  createGrepSearchTool,
  createInspectMemoryTool,
  createListDirectoryTool,
  createReadFileTool,
  createReadLogsTool,
  createRunCommandTool,
  createWriteFileTool,
  ToolRegistry,
  type ProcessResult,
} from '../src/index.js';

let root: string;
let settings: PolicySettings;

beforeEach(async () => {
  root = await realpath(await mkdtemp(join(tmpdir(), 'forgex-tools-')));
  await mkdir(join(root, 'src'), { recursive: true });
  await mkdir(join(root, 'logs'), { recursive: true });
  await writeFile(join(root, 'src', 'a.ts'), 'export const answer = 42;\n// 中文注释\n', 'utf8');
  await writeFile(join(root, 'README.md'), '# Demo\n', 'utf8');
  await writeFile(join(root, 'logs', 'app.log'), ['boot', 'start', 'warn: slow', 'error: boom', 'exit'].join('\n'), 'utf8');
  settings = createDefaultPolicySettings({
    workspaceRoots: [root],
    mode: 'trusted',
    requireApprovalForWrite: false,
    commandTimeoutMs: 20_000,
  });
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

function makeCtx(): ToolContext {
  return {
    workspaceRoot: root,
    cwd: root,
    signal: new AbortController().signal,
    auditId: 'audit-test',
    workspace: new WorkspaceGuard({ roots: [root], writableRoots: [root], protectedPaths: ['.git'] }),
    policy: settings,
  };
}

function expectOk(outcome: ToolOutcome): Extract<ToolOutcome, { ok: true }> {
  if (!outcome.ok) throw new Error(`期望成功，实际失败: ${outcome.summary}`);
  return outcome;
}

describe('ToolRegistry', () => {
  it('注册内置工具并生成 JSON Schema', () => {
    const registry = new ToolRegistry();
    registry.registerAll(createBuiltinTools());
    expect(registry.names()).toEqual(
      expect.arrayContaining([
        'read_file',
        'edit_file',
        'grep_search',
        'git_status',
        'git_diff',
        'inspect_port',
        'inspect_memory',
        'read_logs',
        'run_command',
        'web_search',
        'github_query',
      ]),
    );
    const spec = registry.specs().find((item) => item.function.name === 'read_file');
    expect(spec?.function.parameters).toMatchObject({
      type: 'object',
      properties: { path: { type: 'string' } },
      required: ['path'],
    });
  });

  it('只在显式配置后注册执行、调试、浏览器与 LSP 工具', () => {
    const registry = new ToolRegistry(createBuiltinTools({
      languageServers: [{ id: 'ts', extensions: ['.ts'], languageId: 'typescript', command: 'fake-lsp', args: [] }],
      codeExecution: { nodeCommand: 'node', pythonCommand: 'python', timeoutMs: 5_000, maxOutputBytes: 8_192 },
      debugAdapters: [{ id: 'debugpy', extensions: ['.py'], command: 'python', args: [], launchArgs: {}, attachArgs: {} }],
      browserAutomation: { command: 'chrome', args: [], allowedHosts: ['docs.example.com'], timeoutMs: 5_000 },
    }));
    expect(registry.names()).toEqual(expect.arrayContaining([
      'lsp', 'apply_workspace_edit', 'code_session', 'dap_debug', 'browser_automation',
    ]));
    for (const name of ['lsp', 'apply_workspace_edit', 'code_session', 'dap_debug', 'browser_automation']) {
      expect(registry.require(name).alwaysRequireApproval).toBe(true);
    }
  });

  it('SSH 主机未配置时不注册，配置后注册并把主机写进工具描述', () => {
    expect(new ToolRegistry(createBuiltinTools()).names()).not.toContain('ssh_inspect');

    const registry = new ToolRegistry(createBuiltinTools({
      remoteHosts: [{
        host: '10.0.0.5',
        port: 2222,
        username: 'root',
        privateKeyPath: '/keys/id_ed25519',
        hostKeyFingerprint: 'SHA256:0123456789abcdef',
        aliases: ['生产服务器'],
      }],
    }));
    expect(registry.names()).toContain('ssh_inspect');
    const spec = registry.specs().find((item) => item.function.name === 'ssh_inspect');
    expect(spec?.function.description).toContain('生产服务器 = 10.0.0.5:2222（root）');
  });

  it('远端工作工具只在配置了 remoteRoot 的主机上注册', () => {
    const inspectOnly = new ToolRegistry(createBuiltinTools({
      remoteHosts: [{
        host: '10.0.0.5', username: 'root', privateKeyPath: '/keys/id_ed25519',
        hostKeyFingerprint: 'SHA256:0123456789abcdef',
      }],
    }));
    expect(inspectOnly.names()).toContain('ssh_inspect');
    for (const name of ['ssh_exec', 'ssh_read_file', 'ssh_list_dir', 'ssh_write_file', 'ssh_edit_file']) {
      expect(inspectOnly.names()).not.toContain(name);
    }

    const withRoot = new ToolRegistry(createBuiltinTools({
      remoteHosts: [{
        host: '10.0.0.5', username: 'root', privateKeyPath: '/keys/id_ed25519',
        hostKeyFingerprint: 'SHA256:0123456789abcdef', remoteRoot: '/srv/app',
      }],
    }));
    expect(withRoot.names()).toEqual(expect.arrayContaining([
      'ssh_inspect', 'ssh_exec', 'ssh_read_file', 'ssh_list_dir', 'ssh_write_file', 'ssh_edit_file',
    ]));
    expect(withRoot.require('ssh_exec').riskLevel).toBe('execute');
    expect(withRoot.require('ssh_write_file').riskLevel).toBe('write');
  });

  it('拒绝重复注册与非法名称', () => {
    const registry = new ToolRegistry();
    const tool = createReadFileTool();
    registry.register(tool as never);
    expect(() => registry.register(tool as never)).toThrowError(/重复注册/);
    expect(() =>
      registry.register({ ...tool, name: 'Bad-Name' } as never),
    ).toThrowError(/工具名不合法/);
  });

  it('参数校验失败时返回结构化错误', () => {
    const registry = new ToolRegistry();
    const tool = createReadFileTool();
    registry.register(tool as never);
    const result = registry.parseInput(registry.require('read_file'), { offset: 3 });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error.code).toBe('TOOL_INVALID_INPUT');
  });
});

describe('read_file', () => {
  it('读取文件内容与行范围', async () => {
    const outcome = expectOk(await createReadFileTool().execute({ path: 'src/a.ts' }, makeCtx()));
    expect(outcome.data).toMatchObject({
      path: 'src/a.ts',
      startLine: 1,
      endLine: 2,
      totalLines: 2,
    });
    expect((outcome.data as { content: string }).content).toContain('answer = 42');
    expect((outcome.data as { lineHashes: Array<{ line: number; hash: string }> }).lineHashes[0]).toMatchObject({ line: 1 });
  });

  it('拒绝路径穿越', async () => {
    const outcome = await createReadFileTool().execute({ path: '../secret.txt' }, makeCtx());
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe('WORKSPACE_ESCAPE');
  });
});

describe('edit_file_hashline', () => {
  it('replaces a fully anchored range and rejects a stale interior line without writing', async () => {
    const {readFile,writeFile}=await import('node:fs/promises');
    await writeFile(join(root,'src','range.ts'),'one\r\ntwo\r\nthree\r\n');
    const read=expectOk(await createReadFileTool().execute({path:'src/range.ts'},makeCtx()));
    const hashes=(read.data as {lineHashes:Array<{line:number;hash:string}>}).lineHashes;
    const input={path:'src/range.ts',line:1,lineHash:hashes[0]!.hash,followingHashes:[hashes[1]!.hash],newText:'alpha\nbeta\ngamma'};
    const stale=await createHashlineEditTool().execute({...input,followingHashes:['000000000000']},makeCtx());
    expect(stale.ok).toBe(false);
    expect(stale).toMatchObject({error:{details:{path:'src/range.ts',mismatch:'stale_hashline',offset:1,limit:2}}});
    expect(await readFile(join(root,'src','range.ts'),'utf8')).toBe('one\r\ntwo\r\nthree\r\n');
    expectOk(await createHashlineEditTool().execute(input,makeCtx()));
    expect(await readFile(join(root,'src','range.ts'),'utf8')).toBe('alpha\r\nbeta\r\ngamma\r\nthree\r\n');
  });
  it('replaces the anchored line and rejects stale anchors', async () => {
    const read = expectOk(await createReadFileTool().execute({ path: 'src/a.ts' }, makeCtx()));
    const anchor = (read.data as { lineHashes: Array<{ line: number; hash: string }> }).lineHashes[0]!;
    const edited = expectOk(await createHashlineEditTool().execute({ path: 'src/a.ts', line: anchor.line, lineHash: anchor.hash, newText: 'export const answer = 43;' }, makeCtx()));
    expect(edited.data).toMatchObject({ changed: true, line: 1 });
    expect(edited.fileChanges).toMatchObject([{ path: 'src/a.ts', added: 1, removed: 1 }]);
    const stale = await createHashlineEditTool().execute({ path: 'src/a.ts', line: anchor.line, lineHash: anchor.hash, newText: 'bad' }, makeCtx());
    expect(stale.ok).toBe(false);
    if (!stale.ok) expect(stale.error.code).toBe('TOOL_FAILED');
  });

  it('preserves CRLF line endings', async () => {
    await writeFile(join(root, 'src', 'crlf.ts'), 'one\r\ntwo\r\n', 'utf8');
    const result = expectOk(await createReadFileTool().execute({ path: 'src/crlf.ts' }, makeCtx()));
    const anchor = (result.data as { lineHashes: Array<{ line: number; hash: string }> }).lineHashes[1]!;
    expectOk(await createHashlineEditTool().execute({ path: 'src/crlf.ts', line: anchor.line, lineHash: anchor.hash, newText: 'changed' }, makeCtx()));
    const { readFile } = await import('node:fs/promises');
    expect(await readFile(join(root, 'src', 'crlf.ts'), 'utf8')).toBe('one\r\nchanged\r\n');
  });

  it('preserves mixed line endings on untouched lines', async () => {
    await writeFile(join(root, 'src', 'mixed.ts'), 'one\r\ntwo\nthree\r\n', 'utf8');
    const result = expectOk(await createReadFileTool().execute({ path: 'src/mixed.ts' }, makeCtx()));
    const anchor = (result.data as { lineHashes: Array<{ line: number; hash: string }> }).lineHashes[1]!;
    expectOk(await createHashlineEditTool().execute({ path: 'src/mixed.ts', line: anchor.line, lineHash: anchor.hash, newText: 'changed' }, makeCtx()));
    const { readFile } = await import('node:fs/promises');
    expect(await readFile(join(root, 'src', 'mixed.ts'), 'utf8')).toBe('one\r\nchanged\nthree\r\n');
  });
});

describe('edit_file', () => {
  it('batch edits unique non-overlapping ranges from one snapshot and returns one diff',async()=>{
    const {readFile}=await import('node:fs/promises');
    const path='src/batch.ts',original='const x = 1;\r\nconst y = 2;\r\n';
    await writeFile(join(root,path),original,'utf8');
    const result=expectOk(await createEditFileTool().execute({path,edits:[
      {oldText:'const y = 2;',newText:'const y = "$&";'},
      {oldText:'const x = 1;',newText:'const x = 3;\nconst z = 4;'},
    ]},makeCtx()));
    expect(result.data).toMatchObject({changed:true,batch:true,editCount:2,replacements:2});
    expect(result.fileChanges).toHaveLength(1);
    expect(await readFile(join(root,path),'utf8')).toBe('const x = 3;\r\nconst z = 4;\r\nconst y = "$&";\r\n');
  });
  it('rejects missing, ambiguous, overlapping and sequential-only matches without writing any change',async()=>{
    const {readFile}=await import('node:fs/promises');
    const path='src/batch.ts',original='aaa\nhello world\nlast\n';
    await writeFile(join(root,path),original,'utf8');
    const valid={oldText:'last',newText:'done'};
    for(const edits of [
      [valid,{oldText:'missing',newText:'x'}],
      [valid,{oldText:'aa',newText:'x'}],
      [{oldText:'hello world',newText:'x'},{oldText:'world',newText:'y'}],
      [valid,{oldText:'done',newText:'again'}],
      [valid,valid],
    ]){
      expect((await createEditFileTool().execute({path,edits},makeCtx())).ok).toBe(false);
      expect(await readFile(join(root,path),'utf8')).toBe(original);
    }
  });
  it('validates batch schema and rejects mixed modes, oversized lists and empty edits',async()=>{
    const registry=new ToolRegistry();registry.registerAll(createBuiltinTools());
    const tool=registry.require('edit_file');
    const edits=[{oldText:'answer = 42',newText:'answer = 43'}];
    expect(registry.parseInput(tool,{path:'src/a.ts',edits}).ok).toBe(true);
    for(const raw of [
      {path:'src/a.ts',edits,oldText:'x',newText:'y'},
      {path:'src/a.ts',edits,replaceAll:false},
      {path:'src/a.ts',edits:[]},
      {path:'src/a.ts',edits:Array.from({length:33},()=>edits[0])},
      {path:'src/a.ts',oldText:'x'},
    ])expect(registry.parseInput(tool,raw).ok).toBe(false);
    const spec=registry.specs().find(s=>s.function.name==='edit_file');
    expect(spec?.function.parameters).toMatchObject({type:'object',required:['path'],properties:{edits:{type:'array'}}});
  });
  it('keeps no-op batch unchanged and respects protected paths and cancellation',async()=>{
    const {readFile}=await import('node:fs/promises');
    const path='src/a.ts',original=await readFile(join(root,path),'utf8');
    expect(expectOk(await createEditFileTool().execute({path,edits:[{oldText:'answer = 42',newText:'answer = 42'}]},makeCtx())).data).toMatchObject({changed:false,replacements:0});
    const cancel=new AbortController();cancel.abort();
    expect((await createEditFileTool().execute({path,edits:[{oldText:'answer = 42',newText:'answer = 43'}]},{...makeCtx(),signal:cancel.signal})).ok).toBe(false);
    expect((await createEditFileTool().execute({path:'.git/config',edits:[{oldText:'a',newText:'b'}]},makeCtx())).ok).toBe(false);
    expect(await readFile(join(root,path),'utf8')).toBe(original);
  });
  it('writes literal dollar replacement sequences without interpreting them', async()=>{
    const {readFile}=await import('node:fs/promises');
    const original='const x = "old";\n';
    const replacement='const x = "$& $$ $1 $\x60 $\x27";';
    for(const replaceAll of [false,true]){
      await writeFile(join(root,'src','literal.ts'),original,'utf8');
      expectOk(await createEditFileTool().execute({path:'src/literal.ts',oldText:'const x = "old";',newText:replacement,replaceAll},makeCtx()));
      expect(await readFile(join(root,'src','literal.ts'),'utf8')).toBe(replacement+'\n');
    }
  });
  it('执行替换并返回 unified diff', async () => {
    const outcome = expectOk(
      await createEditFileTool().execute(
        { path: 'src/a.ts', oldText: 'answer = 42', newText: 'answer = 43', replaceAll: false },
        makeCtx(),
      ),
    );
    expect(outcome.data).toMatchObject({ changed: true, added: 1, removed: 1 });
    expect(outcome.fileChanges?.[0]?.lines).toContainEqual({ kind: 'add', newLine: 1, text: 'export const answer = 43;' });
    expect((outcome.data as { diff: string }).diff).toContain('+export const answer = 43;');
    const after = expectOk(await createReadFileTool().execute({ path: 'src/a.ts' }, makeCtx()));
    expect((after.data as { content: string }).content).toContain('answer = 43');
  });

  it('uses later matching lines to suggest a small read without writing or returning source', async () => {
    const path = 'src/a.ts';
    const original = await readFile(join(root,path),'utf8');
    const change = {oldText:'wrong first line\n// 中文注释',newText:'x'};
    for (const input of [{path,...change},{path,edits:[change]}]) {
      const outcome = await createEditFileTool().execute(input,makeCtx());
      expect(outcome).toMatchObject({ok:false,error:{details:{
        path,mismatch:'old_text_missing',candidateLines:[1],suggestedRead:{path,offset:1,limit:8},
      }}});
      expect(JSON.stringify(outcome)).not.toContain('中文注释');
      expect(await readFile(join(root,path),'utf8')).toBe(original);
    }
  });

  it('oldText 不存在时返回明确错误', async () => {
    const outcome = await createEditFileTool().execute(
      { path: 'src/a.ts', oldText: 'not-present', newText: 'x', replaceAll: false },
      makeCtx(),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe('TOOL_FAILED');
  });
});

describe('write_file previews', () => {
  it('shows the actual overwrite, and skips identical and refused writes', async () => {
    const tool = createWriteFileTool();
    const input = { path: 'README.md', content: 'new title\n', overwrite: true };
    const refused = await tool.execute({ ...input, overwrite: false }, makeCtx());
    expect(refused.ok).toBe(false);
    expect(refused).not.toHaveProperty('fileChanges');
    const changed = expectOk(await tool.execute(input, makeCtx()));
    expect(changed.fileChanges?.[0]?.lines).toEqual([
      { kind: 'del', oldLine: 1, text: '# Demo' },
      { kind: 'add', newLine: 1, text: 'new title' },
    ]);
    expect(changed.data).not.toHaveProperty('diff');
    const unchanged = expectOk(await tool.execute(input, makeCtx()));
    expect(unchanged.fileChanges).toBeUndefined();
  });
});

describe('list_directory / grep_search / read_logs', () => {
  it('列出目录项', async () => {
    const outcome = expectOk(await createListDirectoryTool().execute({ path: '.', depth: 2, includeHidden: false, limit: 100 }, makeCtx()));
    const entries = (outcome.data as { entries: Array<{ path: string }> }).entries;
    expect(entries.some((entry) => entry.path === 'src/')).toBe(true);
    expect(entries.some((entry) => entry.path === 'src/a.ts')).toBe(true);
  });

  it('搜索代码（ripgrep 或降级实现）', async () => {
    const outcome = expectOk(
      await createGrepSearchTool().execute(
        { pattern: 'answer = 42', path: '.', caseSensitive: true, maxResults: 10 },
        makeCtx(),
      ),
    );
    const data = outcome.data as { matches: Array<{ path: string; line: number }>; engine: string };
    expect(data.matches.length).toBeGreaterThan(0);
    expect(data.matches[0]).toMatchObject({ path: 'src/a.ts', line: 1 });
  });

  it('读取日志尾部', async () => {
    const outcome = expectOk(await createReadLogsTool().execute({ path: 'logs/app.log', lines: 2 }, makeCtx()));
    expect((outcome.data as { content: string }).content).toBe('error: boom\nexit');
    expect(outcome.truncated).toBe(true);
  });
});

describe('run_command', () => {
  it('执行真实子进程并返回输出', async () => {
    const script = join(root, 'hello.mjs');
    await writeFile(script, "console.log('forgex-ok');\nconsole.error('warn-line');\n", 'utf8');
    const outcome = expectOk(
      await createRunCommandTool().execute(
        { program: process.execPath, args: [script], cwd: '.', timeoutMs: 10_000 },
        makeCtx(),
      ),
    );
    const data = outcome.data as { stdout: string; stderr: string; exitCode: number };
    expect(data.stdout).toContain('forgex-ok');
    expect(data.stderr).toContain('warn-line');
    expect(data.exitCode).toBe(0);
  });

  it('拒绝 shell 与解释器内联代码', async () => {
    const shell = await createRunCommandTool().execute(
      { program: 'bash', args: ['-c', 'echo hi'], cwd: '.', timeoutMs: 5000 },
      makeCtx(),
    );
    expect(shell.ok).toBe(false);
    if (!shell.ok) expect(shell.error.code).toBe('COMMAND_BLOCKED');

    const inline = await createRunCommandTool().execute(
      { program: 'node', args: ['-e', 'console.log(1)'], cwd: '.', timeoutMs: 5000 },
      makeCtx(),
    );
    expect(inline.ok).toBe(false);
    if (!inline.ok) expect(inline.error.code).toBe('COMMAND_BLOCKED');
  });

  it('超时会终止进程并返回 TOOL_TIMEOUT', async () => {
    const script = join(root, 'sleep.mjs');
    await writeFile(script, 'setTimeout(() => {}, 30000);\n', 'utf8');
    const outcome = await createRunCommandTool().execute(
      { program: process.execPath, args: [script], cwd: '.', timeoutMs: 1000 },
      makeCtx(),
    );
    expect(outcome.ok).toBe(false);
    if (!outcome.ok) expect(outcome.error.code).toBe('TOOL_TIMEOUT');
  }, 15_000);

  it('yolo 模式默认只走隔离执行器，显式 allowUnisolatedExecution 才走普通执行器', async () => {
    const script = join(root, 'gate.mjs');
    await writeFile(script, "console.log('gate-ok');\n", 'utf8');
    const yolo = createDefaultPolicySettings({
      workspaceRoots: [root],
      mode: 'yolo',
      requireApprovalForWrite: false,
      commandTimeoutMs: 20_000,
    });
    const ctx: ToolContext = { ...makeCtx(), policy: yolo };

    // 没有隔离执行器时，yolo 必须拒绝裸跑
    const denied = await createRunCommandTool().execute(
      { program: process.execPath, args: [script], cwd: '.', timeoutMs: 10_000 },
      ctx,
    );
    expect(denied.ok).toBe(false);
    if (!denied.ok) expect(denied.error.code).toBe('SANDBOX_UNAVAILABLE');

    let isolatedCalls = 0;
    const isolated = async (): Promise<ProcessResult> => {
      isolatedCalls += 1;
      return {
        code: 0,
        signal: null,
        stdout: 'isolated\n',
        stderr: '',
        truncated: false,
        timedOut: false,
        aborted: false,
        durationMs: 1,
      };
    };

    const sandboxed = await createRunCommandTool({ executeIsolated: isolated }).execute(
      { program: process.execPath, args: [script], cwd: '.', timeoutMs: 10_000 },
      ctx,
    );
    expect(expectOk(sandboxed).data).toMatchObject({ executor: 'os_sandbox', stdout: 'isolated\n' });
    expect(isolatedCalls).toBe(1);

    // 门禁实例显式跳过沙箱：隔离执行器不被调用，命令真实执行
    const gateRun = await createRunCommandTool({ executeIsolated: isolated, allowUnisolatedExecution: true }).execute(
      { program: process.execPath, args: [script], cwd: '.', timeoutMs: 10_000 },
      ctx,
    );
    const gateData = expectOk(gateRun).data as { executor: string; stdout: string };
    expect(gateData.executor).not.toBe('os_sandbox');
    expect(gateData.stdout).toContain('gate-ok');
    expect(isolatedCalls).toBe(1);
  });
});

describe('inspect_memory', () => {
  it.skipIf(process.platform === 'linux' || process.platform === 'win32')('未支持的平台返回工具错误', async () => {
    const outcome = await createInspectMemoryTool().execute({}, makeCtx());
    expect(outcome.ok).toBe(false);
  });
  it.skipIf(process.platform !== 'linux' && process.platform !== 'win32')('返回真实内存数据', async () => {
    const outcome = expectOk(await createInspectMemoryTool().execute({}, makeCtx()));
    expect((outcome.data as { totalBytes: number }).totalBytes).toBeGreaterThan(0);
  }, 20_000);
});
