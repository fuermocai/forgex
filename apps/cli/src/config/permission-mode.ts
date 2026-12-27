/**
 * CLI 权限模式的兼容解析。
 *
 * 为什么单独抽一个纯函数模块：
 *  - CLI 只保留 yolo 一个放开模式；旧配置和命令行写法映射到 yolo；
 *  - 不依赖 Ink / 终端，可以直接单测。
 *
 * 语义必须与 packages/security/src/policy/policy-engine.ts 的 `evaluateMode` 保持一致：
 *  yolo      不逐项审批；硬拒绝、工作区校验和沙箱要求仍由安全策略执行
 */
import type { PermissionMode } from '@forgex/shared';

/** CLI 当前唯一可用的权限模式。 */
export const PERMISSION_MODES: readonly PermissionMode[] = ['yolo'];

/** 各模式的一句话解释（`/mode` 列表与 doctor 自检用） */
export const PERMISSION_MODE_LABELS: Record<PermissionMode, string> = {
  yolo: '放开：不逐项审批；硬拒绝、工作区限制和沙箱要求仍生效',
};

/** 旧模式与常见别名统一映射到唯一的放开模式。 */
const ALIASES: Record<string, PermissionMode> = {
  readonly: 'yolo',
  'read-only': 'yolo',
  ro: 'yolo',
  read: 'yolo',
  standard: 'yolo',
  std: 'yolo',
  default: 'yolo',
  normal: 'yolo',
  trusted: 'yolo',
  trust: 'yolo',
  yolo: 'yolo',
  unsafe: 'yolo',
  danger: 'yolo',
};

/** 判断任意值是否合法权限模式 */
export function isPermissionMode(value: unknown): value is PermissionMode {
  return value === 'yolo';
}

/**
 * 解析字符串为 CLI 权限模式（大小写不敏感；历史模式值兼容映射为 yolo）。
 *
 * @returns 合法模式；无法识别时返回 `null`（由调用方决定报错还是忽略）
 */
export function parsePermissionMode(raw: string): PermissionMode | null {
  const key = raw.trim().toLowerCase();
  if (!key) return null;
  if (isPermissionMode(key)) return key;
  return ALIASES[key] ?? null;
}

/**
 * CLI 只有 yolo。保留此函数供 TUI 兼容调用；旧状态也归一到 yolo。
 */
export function nextPermissionMode(current: PermissionMode): PermissionMode {
  void current;
  return 'yolo';
}

/** 当前权限模式列表，用于 CLI 帮助与错误提示。 */
export function permissionModeList(): string {
  return PERMISSION_MODES.join(' / ');
}

/** 多行模式说明（`/mode` 不带参数时打印） */
export function permissionModeHelp(current: PermissionMode, planMode = false): string {
  const lines = [
    `当前权限模式：yolo（放开）${current === 'yolo' ? '  ← 当前' : ''}`,
    '工具调用不逐项审批；硬拒绝、受保护路径、工作区校验和沙箱要求仍然生效。',
    'readonly / standard / trusted 是兼容旧配置的写法，启动时会映射为 yolo。',
  ];
  if (planMode) {
    lines.push('', '当前处于计划模式，写操作会被拒绝；/mode agent 退出计划模式');
  }
  lines.push('可用 /plan 临时切换只读计划模式');
  return lines.join('\n');
}
