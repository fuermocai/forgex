/**
 * 发布主包及各平台执行器子包。
 *
 * 顺序：先发布平台子包，最后发布主包，避免主包先上线而 optionalDependencies
 * 指向尚未发布的版本。默认要求 dist-npm-executor 下已具备全部受支持平台；
 * 传入 `--allow-missing-platforms` 可只发布已生成的平台，`--executor-only`
 * 则只发布平台子包。
 */
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import {
  EXECUTOR_PLATFORMS,
  executorBinaryName,
  executorPackageName,
  getExecutorPackageDir,
} from './executor-platforms.mjs';
import { readReleaseVersion } from './npm-release.mjs';

const root = resolve(import.meta.dirname, '..');
const version = await readReleaseVersion(root);
const flags = new Set(process.argv.slice(2));

function npmCommand() {
  const candidate = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (existsSync(candidate)) return { cmd: process.execPath, baseArgs: [candidate] };
  return { cmd: process.platform === 'win32' ? 'npm.cmd' : 'npm', baseArgs: [] };
}

function publish(dir) {
  const { cmd, baseArgs } = npmCommand();
  const args = [...baseArgs, 'publish', dir, '--access', 'public', '--registry=https://registry.npmjs.org/'];
  const result = process.platform === 'win32' && cmd !== process.execPath
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', [cmd, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')], {
        cwd: root,
        stdio: 'inherit',
        windowsVerbatimArguments: true,
      })
    : spawnSync(cmd, args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error(`npm publish 失败: ${dir}（exit ${result.status}）`);
  }
}

const stagedPlatforms = [];
const missingPlatforms = [];
for (const { platform, arch } of EXECUTOR_PLATFORMS) {
  const dir = getExecutorPackageDir(root, platform, arch);
  const packageName = executorPackageName(platform, arch);
  const manifestPath = join(dir, 'package.json');
  const binaryPath = join(dir, 'bin', executorBinaryName(platform));
  if (!existsSync(manifestPath) || !existsSync(binaryPath)) {
    missingPlatforms.push(packageName);
    continue;
  }

  const manifest = JSON.parse(await readFile(manifestPath, 'utf8'));
  if (manifest.name !== packageName || manifest.version !== version) {
    missingPlatforms.push(`${packageName} (staged package name/version mismatch)`);
    continue;
  }
  stagedPlatforms.push({ dir, packageName });
}

if (missingPlatforms.length > 0 && !flags.has('--allow-missing-platforms')) {
  throw new Error(
    `缺少平台执行器子包: ${missingPlatforms.join(', ')}。` +
      '请先在对应平台运行 pnpm build:npm / pnpm prepare:npm:executor 并把 dist-npm-executor/<platform>-<arch> 放到本目录，' +
      '或显式传入 --allow-missing-platforms。',
  );
}
if (missingPlatforms.length > 0) {
  console.log(`跳过未准备或版本不匹配的平台执行器: ${missingPlatforms.join(', ')}`);
}

for (const item of stagedPlatforms) {
  console.log(`发布平台执行器子包: ${item.packageName}@${version}`);
  publish(item.dir);
}

if (flags.has('--executor-only')) {
  console.log('已发布平台执行器子包（--executor-only，未发布主包）。');
  process.exit(0);
}

const mainDir = join(root, 'dist-npm');
if (!existsSync(join(mainDir, 'main.js'))) {
  throw new Error('dist-npm/main.js 不存在，请先运行 pnpm build:npm');
}
const mainManifest = JSON.parse(await readFile(join(mainDir, 'package.json'), 'utf8'));
console.log(`发布主包: ${mainManifest.name}@${version}`);
publish(mainDir);
