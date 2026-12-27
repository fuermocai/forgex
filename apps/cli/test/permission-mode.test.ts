import { describe, expect, it } from 'vitest';
import {
  PERMISSION_MODES,
  isPermissionMode,
  nextPermissionMode,
  parsePermissionMode,
  permissionModeHelp,
  permissionModeList,
} from '../src/config/permission-mode.js';

describe('permission mode compatibility', () => {
  it('exposes one permission mode and maps legacy values to yolo', () => {
    expect(PERMISSION_MODES).toEqual(['yolo']);
    for (const legacy of ['readonly', 'standard', 'trusted', 'yolo', 'read-only', 'ro', 'std', 'trust', 'danger']) {
      expect(parsePermissionMode(legacy)).toBe('yolo');
    }
  });

  it('rejects unknown values and only reports yolo as valid', () => {
    expect(parsePermissionMode('plan')).toBeNull();
    expect(parsePermissionMode('root')).toBeNull();
    expect(parsePermissionMode('')).toBeNull();
    expect(isPermissionMode('yolo')).toBe(true);
    expect(isPermissionMode('standard')).toBe(false);
    expect(permissionModeList()).toBe('yolo');
  });

  it('keeps the compatibility cycle fixed at yolo and explains plan mode separately', () => {
    expect(nextPermissionMode('yolo')).toBe('yolo');
    const help = permissionModeHelp('yolo', true);
    expect(help).toContain('当前权限模式：yolo');
    expect(help).toContain('计划模式');
    expect(help).toContain('/plan');
  });
});
