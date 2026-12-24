import { afterEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { createLogger } from '@forgex/shared';
import { loadConfig } from '../src/config/load-config.js';

const ROOT = fileURLToPath(new URL('../../../', import.meta.url));
let root: string | null = null;

afterEach(async () => {
  if (root) await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  root = null;
});

describe('产品边界默认值', () => {
  it('实验性工具在没有配置时默认关闭', async () => {
    root = await mkdtemp(join(tmpdir(), 'forgex-scope-'));
    const { config } = loadConfig({
      cwd: root,
      env: {},
      skipGlobal: true,
      skipCredentials: true,
      logger: createLogger({ level: 'error' }),
    });

    expect(config.tools.codeExecution.enabled).toBe(false);
    expect(config.tools.browserAutomation.enabled).toBe(false);
    expect(config.tools.debugAdapters).toEqual([]);
    expect(config.tools.languageServers).toEqual([]);
  });

  it('产品边界文档明确楔子与实验性能力', async () => {
    const scope = await readFile(join(ROOT, 'docs/PRODUCT-SCOPE.md'), 'utf8');
    expect(scope).toContain('受控内网里的运维 + 改码 Agent');
    expect(scope).toContain('实验性能力（默认关闭');
  });
});
