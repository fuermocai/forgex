import type { ToolCall } from '@forgex/shared';

/** 工具调用的稳定签名（参数按键排序，避免仅键序不同被误判为新调用） */
export function callSignature(call: ToolCall): string {
  return `${call.function.name}:${stableStringify(safeParse(call.function.arguments))}`;
}

/** 忽略参数值、只保留参数键集合的签名：识别"同一工具同类参数、仅值变化"的循环 */
export function callShapeSignature(call: ToolCall): string {
  const parsed = safeParse(call.function.arguments);
  const keys = parsed && typeof parsed === 'object' && !Array.isArray(parsed)
    ? Object.keys(parsed as Record<string, unknown>).sort()
    : [];
  return `${call.function.name}:{${keys.join(',')}}`;
}

export function safeParse(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch {
    return text;
  }
}

function stableStringify(value: unknown): string {
  if (value === null || typeof value !== 'object') return JSON.stringify(value) ?? 'null';
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  const entries = Object.entries(value as Record<string, unknown>).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${entries.map(([key, item]) => `${JSON.stringify(key)}:${stableStringify(item)}`).join(',')}}`;
}
