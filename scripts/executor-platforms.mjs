/**
 * 平台独立 Rust 执行器 npm 子包（forgex-executor-<platform>-<arch>）的共享约定。
 *
 * 包名必须与 packages/tools/src/execution/executor-client.ts 的运行时解析一致。
 * 主包通过 optionalDependencies 声明全部平台子包，npm 只安装 os/cpu 匹配的那一个。
 */
import { chmod, copyFile, mkdir, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { packageMetadata } from './npm-release.mjs';

export const EXECUTOR_PLATFORMS = [
  { platform: 'linux', arch: 'x64' },
  { platform: 'linux', arch: 'arm64' },
  { platform: 'darwin', arch: 'x64' },
  { platform: 'darwin', arch: 'arm64' },
  { platform: 'win32', arch: 'x64' },
];

export function executorPlatformId(platform, arch) {
  return `${platform}-${arch}`;
}

export function executorPackageName(platform, arch) {
  return `forgex-executor-${executorPlatformId(platform, arch)}`;
}

export function executorBinaryName(platform) {
  return platform === 'win32' ? 'forgex-executor.exe' : 'forgex-executor';
}

export function getExecutorPackageDir(root, platform, arch) {
  return join(root, 'dist-npm-executor', executorPlatformId(platform, arch));
}

export function isSupportedExecutorPlatform(platform, arch) {
  return EXECUTOR_PLATFORMS.some((item) => item.platform === platform && item.arch === arch);
}

export function resolveExecutorBinaryForPackaging(root, { platform, arch, env = process.env }) {
  if (!isSupportedExecutorPlatform(platform, arch)) {
    throw new Error(
      `不支持的 Rust 执行器平台: ${executorPlatformId(platform, arch)}` +
        `（支持: ${EXECUTOR_PLATFORMS.map((item) => executorPlatformId(item.platform, item.arch)).join(', ')}）`,
    );
  }
  const explicit = env.FORGEX_EXECUTOR_BIN;
  const binaryPath = explicit
    ? resolve(explicit)
    : join(root, 'target', 'release', executorBinaryName(platform));
  if (!existsSync(binaryPath)) {
    throw new Error(
      `未找到 Rust 执行器二进制: ${binaryPath}。` +
        '请先运行 pnpm cargo:build，或通过 FORGEX_EXECUTOR_BIN 指定已编译的二进制。',
    );
  }
  return binaryPath;
}

/** 生成 dist-npm-executor/<platform>-<arch>/，包含 package.json 与 bin/ 二进制。 */
export async function stageExecutorPackage({ root, version, platform, arch, binaryPath }) {
  const packageName = executorPackageName(platform, arch);
  const outDir = getExecutorPackageDir(root, platform, arch);
  const binaryName = executorBinaryName(platform);
  const binDir = join(outDir, 'bin');
  const stagedBinary = join(binDir, binaryName);

  await mkdir(binDir, { recursive: true });
  await copyFile(binaryPath, stagedBinary);
  // POSIX 上 npm pack 会保留文件权限，执行器需要可执行位且不可被同组/其他用户写。
  await chmod(stagedBinary, 0o755);

  const meta = packageMetadata();
  const manifest = {
    name: packageName,
    version,
    description: `ForgeX native command executor binary (${executorPlatformId(platform, arch)})`,
    license: 'Apache-2.0',
    os: [platform],
    cpu: [arch],
    files: [`bin/${binaryName}`],
    publishConfig: {
      access: 'public',
      registry: 'https://registry.npmjs.org/',
    },
    ...meta,
  };

  await writeFile(join(outDir, 'package.json'), `${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  return { packageName, outDir, binaryName, binaryPath: stagedBinary };
}
