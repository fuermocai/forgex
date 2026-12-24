/**
 * 源码树哈希（审计项 20·Q1）。
 *
 * 评测套件必须能回答一个问题："dist 是不是由当前这份源码构建出来的？"
 * 比较 mtime 在时区差异、`git checkout` 回滚时间戳、`cp -p` 拷贝时会误判，
 * 因此这里改为对源码文件做内容哈希，并在构建结束时把结果写进 dist 清单。
 *
 * 清单是"构建时刻的源码指纹"，不含时间戳判断逻辑：
 *   - 命中：构建产物与当前源码一致
 *   - 不一致：源码在构建后被改过，评测会跑旧代码，直接拒绝
 */
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join, relative, resolve } from 'node:path';

/** 参与构建的源码目录（相对仓库根） */
export const BUILD_SOURCE_ROOTS = [
  'apps/cli/src',
  'packages/core/src',
  'packages/tools/src',
  'packages/security/src',
  'packages/models/src',
  'packages/shared/src',
];

/** 参与哈希的源文件后缀 */
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts'];

export const MANIFEST_PATH = join('apps', 'cli', 'dist', '.forgex-src-manifest.json');

/** 递归收集源码文件（跳过 node_modules / dist / 测试文件） */
function collectSourceFiles(rootAbs, out = []) {
  if (!existsSync(rootAbs)) return out;
  for (const entry of readdirSync(rootAbs, { withFileTypes: true })) {
    if (entry.name === 'node_modules' || entry.name === 'dist' || entry.name === '.git') continue;
    const abs = join(rootAbs, entry.name);
    if (entry.isDirectory()) {
      collectSourceFiles(abs, out);
      continue;
    }
    if (!SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) continue;
    if (/\.(test|spec)\.(ts|tsx|mts)$/.test(entry.name)) continue;
    out.push(abs);
  }
  return out;
}

/**
 * 计算源码树指纹。
 * 对 (相对路径, 内容) 排序后逐条累加，任何文件内容变化都会改变结果。
 */
export function sourceTreeHash(repoRoot = process.cwd(), roots = BUILD_SOURCE_ROOTS) {
  const files = roots.flatMap((root) => collectSourceFiles(resolve(repoRoot, root)));
  files.sort((a, b) => a.localeCompare(b));
  const hash = createHash('sha256');
  for (const abs of files) {
    hash.update(relative(repoRoot, abs).split('\\').join('/'));
    hash.update('\0');
    hash.update(readFileSync(abs));
    hash.update('\0');
  }
  return { hash: hash.digest('hex'), files: files.length };
}

/** 构建收尾：把当前源码指纹写进 dist，供评测套件比对 */
export function writeBuildManifest(repoRoot = process.cwd()) {
  const { hash, files } = sourceTreeHash(repoRoot);
  const target = join(repoRoot, MANIFEST_PATH);
  writeFileSync(target, `${JSON.stringify({ hash, files, roots: BUILD_SOURCE_ROOTS }, null, 2)}\n`, 'utf8');
  return { hash, files, target };
}

/** 读取已写入的清单；不存在或损坏时返回 null（调用方回退到旧逻辑） */
export function readBuildManifest(repoRoot = process.cwd()) {
  const target = join(repoRoot, MANIFEST_PATH);
  if (!existsSync(target)) return null;
  try {
    const parsed = JSON.parse(readFileSync(target, 'utf8'));
    if (typeof parsed?.hash !== 'string' || parsed.hash.length < 16) return null;
    return parsed;
  } catch {
    return null;
  }
}

/** 命令行入口：pnpm build 的最后一步 */
if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('build-manifest.mjs')) {
  const repoRoot = resolve(process.argv[2] ?? process.cwd());
  const result = writeBuildManifest(repoRoot);
  process.stdout.write(`已写入构建清单: ${relative(repoRoot, result.target)}（${result.files} 个源文件，hash=${result.hash.slice(0, 12)}）\n`);
}
