import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

export const REPOSITORY_URL = 'https://github.com/fuermocai/forgex';

export function packageMetadata() {
  return {
    repository: {
      type: 'git',
      url: `git+${REPOSITORY_URL}.git`,
    },
    homepage: `${REPOSITORY_URL}#readme`,
    bugs: {
      url: `${REPOSITORY_URL}/issues`,
    },
  };
}

/**
 * 版本号必须三处一致：version.ts、根 package.json、apps/cli/package.json。
 * 不一致时直接失败，防止发出与仓库版本不符的包。
 */
export async function readReleaseVersion(root) {
  const versionSource = await readFile(join(root, 'apps/cli/src/version.ts'), 'utf8');
  const version = /VERSION\s*=\s*['"]([^'"]+)['"]/.exec(versionSource)?.[1];
  if (!version) {
    throw new Error('无法从 apps/cli/src/version.ts 读取 VERSION');
  }

  const cliPkg = JSON.parse(await readFile(join(root, 'apps/cli/package.json'), 'utf8'));
  const rootPkg = JSON.parse(await readFile(join(root, 'package.json'), 'utf8'));
  const mismatches = [
    ['apps/cli/package.json', cliPkg.version],
    ['package.json（根）', rootPkg.version],
  ].filter(([, value]) => value !== version);
  if (mismatches.length > 0) {
    throw new Error(
      `版本号不一致：version.ts=${version}，${mismatches.map(([file, value]) => `${file}=${value}`).join('，')}。发布前三处必须同步。`,
    );
  }
  return version;
}
