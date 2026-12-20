/**
 * 生成 npm 发布目录 `dist-npm/`。
 *
 * 前置：`pnpm build && tsup --config tsup.npm.config.ts`
 *
 * CLI/SDK 以 bundle 发布，不依赖仓库内的 `@forgex/*` 私有包；
 * 补丁版 sandbox-runtime 与 Zod 作为 bundledDependencies 随包分发。
 */
import { cp, copyFile, mkdir, readFile, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');
const outDir = join(root, 'dist-npm');
const cliRequire = createRequire(join(root, 'apps/cli/package.json'));
const versionSource = await readFile(join(root, 'apps/cli/src/version.ts'), 'utf8');
const version = /VERSION\s*=\s*['"]([^'"]+)['"]/.exec(versionSource)?.[1];

if (!version) {
  throw new Error('无法从 apps/cli/src/version.ts 读取 VERSION');
}
if (!existsSync(join(outDir, 'main.js')) || !existsSync(join(outDir, 'sdk.js')) || !existsSync(join(outDir, 'sdk.d.ts'))) {
  throw new Error('dist-npm/main.js、sdk.js 或 sdk.d.ts 不存在，请先运行 tsup --config tsup.npm.config.ts');
}

// 版本号必须三处一致：version.ts、根 package.json、apps/cli/package.json。
// 不一致时直接失败，防止发出与仓库版本不符的包。
const cliPkg = JSON.parse(await readFile(join(root, 'apps/cli/package.json'), 'utf8'));
const rootPkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
const mismatches = [
  ['apps/cli/package.json', cliPkg.version],
  ['package.json（根）', rootPkg.version],
].filter(([, v]) => v !== version);
if (mismatches.length > 0) {
  throw new Error(
    `版本号不一致：version.ts=${version}，${mismatches.map(([f, v]) => `${f}=${v}`).join('，')}。发布前三处必须同步。`,
  );
}

const packageName = process.env.FORGEX_NPM_PACKAGE ?? 'forgex-agent';
const repositoryUrl = 'https://github.com/fuermocai/forgex';

const manifest = {
  name: packageName,
  version,
  description: 'ForgeX - TUI-first coding & DevOps agent runtime',
  license: 'MIT',
  type: 'module',
  main: './main.js',
  exports: {
    '.': './main.js',
    './sdk': {
      types: './sdk.d.ts',
      import: './sdk.js',
    },
  },
  bin: {
    forgex: 'main.js',
  },
  files: [
    'main.js',
    'sdk.js',
    'sdk.d.ts',
    'SDK.md',
    'windows-srt-helper.js',
    'windows-srt-policy.js',
    'README.md',
    'node_modules/@anthropic-ai/sandbox-runtime',
    'node_modules/zod',
  ],
  bundledDependencies: ['@anthropic-ai/sandbox-runtime', 'zod'],
  engines: {
    node: '>=22.13.0',
  },
  dependencies: {
    '@anthropic-ai/sandbox-runtime': '0.0.83',
    ink: '5.2.1',
    react: '18.3.1',
    ssh2: '^1.17.0',
    yaml: '2.9.1',
    zod: '4.6.7',
  },
  publishConfig: {
    access: 'public',
    // 发布必须指向官方 registry：npmmirror 等镜像只读，不接受 publish。
    registry: 'https://registry.npmjs.org/',
  },
  repository: {
    type: 'git',
    url: `git+${repositoryUrl}.git`,
  },
  homepage: `${repositoryUrl}#readme`,
  bugs: {
    url: `${repositoryUrl}/issues`,
  },
  keywords: [
    'forgex',
    'agent',
    'coding',
    'devops',
    'tui',
    'deepseek',
    'cli',
  ],
};

await mkdir(outDir, { recursive: true });
await writeFile(join(outDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
const sandboxRuntimeEntry = cliRequire.resolve('@anthropic-ai/sandbox-runtime');
const sandboxRuntimeRoot = resolve(sandboxRuntimeEntry, '..', '..');
const zodEntry = cliRequire.resolve('zod');
const zodRoot = resolve(zodEntry, '..');
const bundledRuntimeDir = join(outDir, 'node_modules', '@anthropic-ai', 'sandbox-runtime');
const bundledZodDir = join(outDir, 'node_modules', 'zod');
await cp(sandboxRuntimeRoot, bundledRuntimeDir, { recursive: true, dereference: true });
await cp(zodRoot, bundledZodDir, { recursive: true, dereference: true });
const bundledRuntime = JSON.parse(await readFile(join(bundledRuntimeDir, 'package.json'), 'utf8'));
const bundledZod = JSON.parse(await readFile(join(bundledZodDir, 'package.json'), 'utf8'));
if (bundledRuntime.dependencies?.zod !== '4.6.7' || bundledZod.version !== '4.6.7') {
  throw new Error(
    `npm bundle 依赖版本不匹配：sandbox-runtime zod=${bundledRuntime.dependencies?.zod}, zod=${bundledZod.version}`,
  );
}
await copyFile(join(root, 'apps/cli/README.md'), join(outDir, 'README.md'));
await copyFile(join(root, 'packages/sdk/README.md'), join(outDir, 'SDK.md'));
await copyFile(join(root, 'apps/cli/dist/runtime/windows-srt-helper.js'), join(outDir, 'windows-srt-helper.js'));
await copyFile(join(root, 'apps/cli/dist/runtime/windows-srt-policy.js'), join(outDir, 'windows-srt-policy.js'));

if (existsSync(join(root, 'LICENSE'))) {
  await copyFile(join(root, 'LICENSE'), join(outDir, 'LICENSE'));
}

console.log(`npm 发布目录已生成: ${outDir}`);
console.log(`包名: ${packageName}@${version}`);
