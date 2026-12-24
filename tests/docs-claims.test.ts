import { describe, expect, it } from 'vitest';
import { readFile, readdir } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = fileURLToPath(new URL('../', import.meta.url));

async function sourceFiles(dir: string): Promise<string[]> {
  const entries = await readdir(dir, { withFileTypes: true });
  const files: string[] = [];
  for (const entry of entries) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) files.push(...(await sourceFiles(full)));
    else if (entry.isFile() && entry.name.endsWith('.ts')) files.push(full);
  }
  return files;
}

/**
 * Documentation claims that are load-bearing for trust are asserted against
 * source. If one of these fails, either the implementation changed without
 * updating the docs, or the docs overstate what the implementation does.
 */
describe('文档声明与源码一致', () => {
  it('README 列出的每个 forgex 子命令都在 CLI 入口中实现', async () => {
    const readme = await readFile(join(ROOT, 'apps/cli/README.md'), 'utf8');
    const main = await readFile(join(ROOT, 'apps/cli/src/main.ts'), 'utf8');
    const implemented = new Set([...main.matchAll(/case '([a-z][a-z0-9-]*)':/g)].map((m) => m[1]!));
    const documented = [...readme.matchAll(/^\s*forgex\s+([a-z][a-z0-9-]*)/gm)].map((m) => m[1]!);
    const missing = [...new Set(documented)].filter((command) => !implemented.has(command));
    expect(missing, `README 宣称但 main.ts 未实现: ${missing.join(', ')}`).toEqual([]);
  });

  it('README 不再声称“写文件默认需要审批”', async () => {
    const readme = await readFile(join(ROOT, 'apps/cli/README.md'), 'utf8');
    expect(readme).not.toMatch(/写文件默认需要审批/);
  });

  it('MCP 集成只有 stdio 客户端，没有 HTTP/SSE 传输', async () => {
    const dir = join(ROOT, 'packages/integrations/src/mcp');
    const files = (await readdir(dir)).filter((name) => name.endsWith('.ts')).sort();
    expect(files).toEqual(['mcp-stdio-client.ts', 'mcp-tool-adapter.ts']);

    for (const file of await sourceFiles(join(ROOT, 'packages/integrations/src'))) {
      const text = await readFile(file, 'utf8');
      expect(text, `${file} 引入了非 stdio 传输`).not.toMatch(/StreamableHTTP|SSEClientTransport/);
    }

    const doc = await readFile(join(ROOT, 'docs/MCP.md'), 'utf8');
    expect(doc).toContain('不提供 MCP 服务端、HTTP/SSE/WebSocket 传输');
  });

  it('OS 沙箱只有 run_command 一个调用点', async () => {
    const callers: string[] = [];
    for (const pkg of await readdir(join(ROOT, 'packages'), { withFileTypes: true })) {
      if (!pkg.isDirectory()) continue;
      const src = join(ROOT, 'packages', pkg.name, 'src');
      let files: string[];
      try {
        files = await sourceFiles(src);
      } catch {
        continue;
      }
      for (const file of files) {
        const text = await readFile(file, 'utf8');
        if (/executeIsolated\s*\(/.test(text) && file !== join(src, 'execution', 'run-command.ts')) {
          callers.push(file);
        }
      }
    }

    expect(callers, '沙箱覆盖范围扩大时，必须同步更新 docs/SECURITY.md 与 docs/MCP.md').toEqual([]);

    const security = await readFile(join(ROOT, 'docs/SECURITY.md'), 'utf8');
    expect(security).toMatch(/只覆盖[^\n]*run_command|仅覆盖[^\n]*run_command|覆盖范围[^\n]*run_command/);
  });
});
