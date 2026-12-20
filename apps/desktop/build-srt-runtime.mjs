/**
 * 生成桌面端 Windows SRT 沙箱 helper 运行时（apps/desktop/out/srt-runtime）。
 *
 * 桌面端主进程把 CLI 运行时打进了 out/main/index.js，但 Windows SRT 后端需要一个
 * 独立子进程脚本 `windows-srt-helper.js`（由 apps/cli/src/runtime/isolated-command.ts
 * 按路径启动）。这里用 tsup 把 helper 及其依赖（@anthropic-ai/sandbox-runtime 等）
 * 打成一个自包含的 ESM 文件，并把上游随包的 srt-win.exe 复制到同一目录：
 *
 *   out/srt-runtime/
 *     package.json              # {"type":"module"}：resources 下没有外层 package.json
 *     windows-srt-helper.js
 *     srt-win/<arch>/srt-win.exe
 *
 * electron-builder 通过 extraResources 把整个目录放到 resources/srt-runtime
 * （asar 外，可直接执行），isolated-command 会优先在该位置查找 helper。
 */
import { cp, writeFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { createRequire } from 'node:module';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from 'tsup';

const desktopRoot = resolve(dirname(fileURLToPath(import.meta.url)));
const cliRoot = resolve(desktopRoot, '..', 'cli');
const outDir = join(desktopRoot, 'out', 'srt-runtime');

await build({
  entry: { 'windows-srt-helper': join(cliRoot, 'src', 'runtime', 'windows-srt-helper.ts') },
  outDir,
  format: ['esm'],
  platform: 'node',
  target: 'node22',
  bundle: true,
  splitting: false,
  sourcemap: false,
  minify: false,
  clean: true,
  dts: false,
  silent: true,
  tsconfig: join(cliRoot, 'tsconfig.json'),
  // desktop package.json 里没有 @anthropic-ai/sandbox-runtime，默认会被 bundle；
  // 显式声明避免未来 desktop 依赖列表变化时 helper 悄悄变成外部 import。
  noExternal: [/^@anthropic-ai\//, /^zod(\/|$)/, /^commander(\/|$)/, /^node-forge(\/|$)/, /^@pondwader\//],
  outExtension: () => ({ js: '.js' }),
});

const helperPath = join(outDir, 'windows-srt-helper.js');
if (!existsSync(helperPath)) {
  throw new Error(`SRT helper build did not produce ${helperPath}`);
}

// out/srt-runtime 会被复制到 resources/ 下，那里没有最近的 package.json；
// 显式声明 ESM，Node（含 ELECTRON_RUN_AS_NODE）才会按模块加载 .js。
await writeFile(join(outDir, 'package.json'), `${JSON.stringify({ type: 'module' }, null, 2)}\n`, 'utf8');

const cliRequire = createRequire(join(cliRoot, 'package.json'));
const sandboxRuntimeEntry = cliRequire.resolve('@anthropic-ai/sandbox-runtime');
const sandboxRuntimeRoot = resolve(dirname(sandboxRuntimeEntry), '..');
const srtWinVendor = join(sandboxRuntimeRoot, 'vendor', 'srt-win');
if (!existsSync(srtWinVendor)) {
  throw new Error(`Missing vendored srt-win binaries: ${srtWinVendor}`);
}
await cp(srtWinVendor, join(outDir, 'srt-win'), { recursive: true, dereference: true });

console.log(`SRT helper runtime ready: ${outDir}`);
