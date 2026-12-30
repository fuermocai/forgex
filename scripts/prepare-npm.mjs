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
import {
  EXECUTOR_PLATFORMS,
  executorBinaryName,
  executorPackageName,
  getExecutorPackageDir,
  resolveExecutorBinaryForPackaging,
  stageExecutorPackage,
} from './executor-platforms.mjs';
import { packageMetadata, readReleaseVersion } from './npm-release.mjs';

const root = resolve(import.meta.dirname, '..');
const outDir = join(root, 'dist-npm');
const cliRequire = createRequire(join(root, 'apps/cli/package.json'));
const version = await readReleaseVersion(root);

const platform = process.env.FORGEX_EXECUTOR_PLATFORM ?? process.platform;
const arch = process.env.FORGEX_EXECUTOR_ARCH ?? process.arch;
const binaryPath = resolveExecutorBinaryForPackaging(root, { platform, arch });
const stagedExecutor = await stageExecutorPackage({ root, version, platform, arch, binaryPath });

async function collectStagedExecutorDependencies() {
  // Tag releases include all platform packages even though this runner only stages its native binary.
  if (process.env.FORGEX_NPM_ALL_EXECUTORS === 'true') {
    return Object.fromEntries(
      EXECUTOR_PLATFORMS.map(({ platform, arch }) => [executorPackageName(platform, arch), version]),
    );
  }

  const dependencies = {};
  for (const item of EXECUTOR_PLATFORMS) {
    const dir = getExecutorPackageDir(root, item.platform, item.arch);
    const manifestPath = join(dir, 'package.json');
    const binaryPath = join(dir, 'bin', executorBinaryName(item.platform));
    if (!existsSync(manifestPath) || !existsSync(binaryPath)) continue;

    const staged = JSON.parse(await readFile(manifestPath, 'utf8'));
    const expectedName = executorPackageName(item.platform, item.arch);
    if (staged.name === expectedName && staged.version === version) {
      dependencies[expectedName] = version;
    }
  }
  return dependencies;
}

if (!existsSync(join(outDir, 'main.js')) || !existsSync(join(outDir, 'sdk.js')) || !existsSync(join(outDir, 'sdk.d.ts'))) {
  throw new Error('dist-npm/main.js、sdk.js 或 sdk.d.ts 不存在，请先运行 tsup --config tsup.npm.config.ts');
}

const packageName = process.env.FORGEX_NPM_PACKAGE ?? 'forgex-agent';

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
  // 按 os/cpu 自动选择平台子包；子包由 pnpm prepare:npm:executor 生成并单独发布。
  optionalDependencies: await collectStagedExecutorDependencies(),
  publishConfig: {
    access: 'public',
    // 发布必须指向官方 registry：npmmirror 等镜像只读，不接受 publish。
    registry: 'https://registry.npmjs.org/',
  },
  ...packageMetadata(),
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
console.log(`平台执行器子包已生成: ${stagedExecutor.outDir}（${stagedExecutor.packageName}@${version}）`);
