import { chmodSync, existsSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { mkdirSync } from 'node:fs';
import type { ProjectSelection, RemoteProjectBinding } from '../shared/desktop-api.js';

const MAX_RECENT_PROJECTS = 10;

export class RecentProjectStore {
  constructor(private readonly filePath: string) {}

  list(): ProjectSelection[] {
    if (!existsSync(this.filePath)) return [];
    try {
      const value: unknown = JSON.parse(readFileSync(this.filePath, 'utf8'));
      if (!Array.isArray(value)) return [];
      return value.filter(isProjectSelection).slice(0, MAX_RECENT_PROJECTS);
    } catch {
      return [];
    }
  }

  remember(project: ProjectSelection): void {
    const list = [project, ...this.list().filter((item) => item.path !== project.path)].slice(0, MAX_RECENT_PROJECTS);
    mkdirSync(dirname(this.filePath), { recursive: true });
    writeFileSync(this.filePath, `${JSON.stringify(list, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 });
    try {
      chmodSync(this.filePath, 0o600);
    } catch {
      // Windows permissions are managed by the user profile ACL.
    }
  }
}

function isProjectSelection(value: unknown): value is ProjectSelection {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const item = value as Record<string, unknown>;
  if (typeof item.path !== 'string' || typeof item.name !== 'string') return false;
  // 旧数据没有 remote 字段，缺省即为本地项目，保持兼容
  if (item.remote === undefined) return true;
  return isRemoteProjectBinding(item.remote);
}

function isRemoteProjectBinding(value: unknown): value is RemoteProjectBinding {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const binding = value as Record<string, unknown>;
  return typeof binding.hostId === 'string' && /^[\w-]{1,100}$/.test(binding.hostId)
    && typeof binding.hostName === 'string' && binding.hostName.length > 0 && binding.hostName.length <= 120
    && typeof binding.remoteRoot === 'string' && binding.remoteRoot.startsWith('/') && binding.remoteRoot.length <= 4096
    && !binding.remoteRoot.split('/').some((segment) => segment === '.' || segment === '..');
}
