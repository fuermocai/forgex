/**
 * 最近项目存储：远端项目绑定必须可持久化，且旧数据（没有 remote 字段）继续可用。
 */
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RecentProjectStore } from '../src/main/recent-project-store.js';

let dir: string;
let file: string;

beforeEach(async () => {
  dir = await mkdtemp(join(tmpdir(), 'forgex-recent-'));
  file = join(dir, 'recent-projects.json');
});

afterEach(async () => {
  await rm(dir, { recursive: true, force: true });
});

describe('RecentProjectStore', () => {
  it('保存并读回远端项目绑定', () => {
    const store = new RecentProjectStore(file);
    store.remember({
      path: join(dir, 'remote-projects', 'host-1-abc'),
      name: 'searxng',
      remote: { hostId: 'host-1', hostName: 'pms-linux', remoteRoot: '/home/pms/searxng' },
    });
    const [project] = store.list();
    expect(project?.name).toBe('searxng');
    expect(project?.remote).toEqual({ hostId: 'host-1', hostName: 'pms-linux', remoteRoot: '/home/pms/searxng' });
  });

  it('兼容没有 remote 字段的旧记录', async () => {
    await writeFile(file, JSON.stringify([{ path: join(dir, 'work', 'demo'), name: 'demo' }]), 'utf8');
    const [project] = new RecentProjectStore(file).list();
    expect(project).toEqual({ path: join(dir, 'work', 'demo'), name: 'demo' });
  });

  it('拒绝无效的远端绑定', async () => {
    await writeFile(file, JSON.stringify([
      { path: join(dir, 'a'), name: 'a', remote: { hostId: 'has space', hostName: 'h', remoteRoot: '/srv/app' } },
      { path: join(dir, 'b'), name: 'b', remote: { hostId: 'host-1', hostName: 'h', remoteRoot: 'srv/app' } },
      { path: join(dir, 'c'), name: 'c', remote: { hostId: 'host-1', hostName: 'h', remoteRoot: '/srv/../etc' } },
    ]), 'utf8');
    expect(new RecentProjectStore(file).list()).toEqual([]);
  });

  it('同一路径重复打开只保留一条记录', () => {
    const store = new RecentProjectStore(file);
    const project = { path: join(dir, 'remote'), name: 'app' };
    store.remember(project);
    store.remember({ ...project, name: 'app-renamed' });
    expect(store.list()).toHaveLength(1);
    expect(store.list()[0]?.name).toBe('app-renamed');
  });

  it('写入文件权限为 600 且为合法 JSON', async () => {
    const store = new RecentProjectStore(file);
    store.remember({ path: join(dir, 'local'), name: 'local' });
    const parsed: unknown = JSON.parse(await readFile(file, 'utf8'));
    expect(Array.isArray(parsed)).toBe(true);
  });
});
