/**
 * 打包主包与已生成的平台执行器子包为 tarball。
 * 默认输出到仓库根目录；可用 `--output-dir <dir>` 指定其他目录。
 * 发布前应先运行 `pnpm build:npm`。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readdirSync } from 'node:fs';
import { mkdir, readFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';

const root = resolve(import.meta.dirname, '..');

function readOutputDirArg() {
  const index = process.argv.indexOf('--output-dir');
  const inline = process.argv.find((arg) => arg.startsWith('--output-dir='));
  if (index >= 0 && inline) throw new Error('--output-dir 只能指定一次');
  if (index >= 0) {
    const value = process.argv[index + 1];
    if (!value || value.startsWith('--')) throw new Error('--output-dir 缺少目录参数');
    return value;
  }
  return inline ? inline.slice('--output-dir='.length) : undefined;
}

const outputDirArg = readOutputDirArg();
const packDestination = outputDirArg ? resolve(root, outputDirArg) : root;

function npmCommand() {
  const candidate = join(dirname(process.execPath), 'node_modules', 'npm', 'bin', 'npm-cli.js');
  if (existsSync(candidate)) return { cmd: process.execPath, baseArgs: [candidate] };
  return { cmd: process.platform === 'win32' ? 'npm.cmd' : 'npm', baseArgs: [] };
}

function pack(dir) {
  const { cmd, baseArgs } = npmCommand();
  const dryRun = process.argv.includes('--dry-run');
  const args = [...baseArgs, 'pack', dir, ...(dryRun ? ['--dry-run'] : ['--pack-destination', packDestination])];
  const result = process.platform === 'win32' && cmd !== process.execPath
    ? spawnSync(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', [cmd, ...args].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ')], {
        cwd: root,
        stdio: 'inherit',
        windowsVerbatimArguments: true,
      })
    : spawnSync(cmd, args, { cwd: root, stdio: 'inherit' });
  if (result.status !== 0) {
    throw new Error(`npm pack 失败: ${dir}（exit ${result.status}）`);
  }
}

if (!process.argv.includes('--dry-run')) {
  await mkdir(packDestination, { recursive: true });
}

const mainDir = join(root, 'dist-npm');
if (!existsSync(join(mainDir, 'main.js'))) {
  throw new Error('dist-npm/main.js 不存在，请先运行 pnpm build:npm');
}
const mainManifest = JSON.parse(await readFile(join(mainDir, 'package.json'), 'utf8'));

const executorRoot = join(root, 'dist-npm-executor');
if (existsSync(executorRoot)) {
  const entries = readdirSync(executorRoot, { withFileTypes: true })
    .filter((entry) => entry.isDirectory() && existsSync(join(executorRoot, entry.name, 'package.json')))
    .sort((a, b) => a.name.localeCompare(b.name));
  for (const entry of entries) {
    const dir = join(executorRoot, entry.name);
    const manifest = JSON.parse(await readFile(join(dir, 'package.json'), 'utf8'));
    if (manifest.version === mainManifest.version) pack(dir);
  }
}
pack(mainDir);
