/**
 * 仅生成平台独立 Rust 执行器 npm 子包 `dist-npm-executor/<platform>-<arch>/`。
 *
 * 用于 CI 各平台矩阵：不需要先构建 TS/主包，只要求对应平台的
 * `target/release/forgex-executor(.exe)` 已由 cargo 编译，或通过
 * `FORGEX_EXECUTOR_BIN` 指定二进制路径。
 */
import { resolve } from 'node:path';
import {
  executorPackageName,
  resolveExecutorBinaryForPackaging,
  stageExecutorPackage,
} from './executor-platforms.mjs';
import { readReleaseVersion } from './npm-release.mjs';

const root = resolve(import.meta.dirname, '..');
const version = await readReleaseVersion(root);
const platform = process.env.FORGEX_EXECUTOR_PLATFORM ?? process.platform;
const arch = process.env.FORGEX_EXECUTOR_ARCH ?? process.arch;
const binaryPath = resolveExecutorBinaryForPackaging(root, { platform, arch });
const staged = await stageExecutorPackage({ root, version, platform, arch, binaryPath });

console.log(`平台执行器子包已生成: ${staged.outDir}（${executorPackageName(platform, arch)}@${version}）`);
