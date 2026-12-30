import { readFile, writeFile } from 'node:fs/promises';
import { resolve } from 'node:path';

const version = process.argv[2];
const semverPattern = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*)(?:\.(?:0|[1-9]\d*|\d*[A-Za-z-][0-9A-Za-z-]*))*)?(?:\+[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/;
if (!version || process.argv.length !== 3 || !semverPattern.test(version)) {
  throw new Error('Usage: pnpm release:set-version <semver>');
}

const root = resolve(import.meta.dirname, '..');
const manifests = [
  'package.json',
  'apps/cli/package.json',
  'apps/desktop/package.json',
];
const updates = [];

for (const relativePath of manifests) {
  const path = resolve(root, relativePath);
  const source = await readFile(path, 'utf8');
  const manifest = JSON.parse(source);
  manifest.version = version;
  updates.push([path, `${JSON.stringify(manifest, null, 2)}\n`]);
}

const versionPath = resolve(root, 'apps/cli/src/version.ts');
const versionSource = await readFile(versionPath, 'utf8');
const declaration = /export const VERSION\s*=\s*(['"])[^'"]+\1;/g;
const declarations = [...versionSource.matchAll(declaration)];
if (declarations.length !== 1) {
  throw new Error('Expected exactly one exported VERSION declaration in apps/cli/src/version.ts.');
}
updates.push([
  versionPath,
  versionSource.replace(declaration, `export const VERSION = '${version}';`),
]);

for (const [path, content] of updates) {
  const current = await readFile(path, 'utf8');
  if (current !== content) await writeFile(path, content, 'utf8');
}

console.log(`Synchronized release version ${version} across ${updates.length} files.`);
