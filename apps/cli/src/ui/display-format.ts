import stringWidth from 'string-width';
import { fileDisplayText, redactText } from '@forgex/shared';

export function describeToolInput(input: unknown): string {
  if (!input || typeof input !== 'object' || Array.isArray(input)) return '';
  const record = input as Record<string, unknown>;
  if (typeof record.path === 'string') return truncateMiddle(fileDisplayText(record.path), 56);
  if (typeof record.program === 'string') {
    const args = Array.isArray(record.args) ? record.args.map(String).join(' ') : '';
    return redactText(truncateMiddle(`${record.program} ${args}`.trim(), 64));
  }
  if (typeof record.pattern === 'string') return redactText(truncateMiddle(record.pattern, 56));
  try {
    return redactText(truncateMiddle(JSON.stringify(input), 64));
  } catch {
    return '';
  }
}

/** Keep the complete reply in streamingRef while bounding the live frame to a terminal-sized tail. */
export function appendStreamingPreview(current: string, delta: string, maxLines: number, maxWidth: number): string {
  return renderStreamingPreview(`${current}${delta}`, maxLines, maxWidth);
}

export function renderStreamingPreview(text: string, maxLines: number, maxWidth: number): string {
  if (!text) return '';
  const lines = text.split('\n');
  const omitted = lines.length > maxLines || (lines[0]?.startsWith('… ') ?? false);
  const visibleLines = lines.slice(-maxLines);
  if (omitted && visibleLines.length > 0) {
    visibleLines[0] = `… ${(visibleLines[0] ?? '').replace(/^…\s?/, '')}`;
  }
  return visibleLines.map((line) => truncateStreamingLine(line, maxWidth)).join('\n');
}

function truncateStreamingLine(line: string, maxWidth: number): string {
  if (stringWidth(line) <= maxWidth) return line;
  let suffix = '';
  let suffixWidth = 0;
  for (const character of Array.from(line).reverse()) {
    const characterWidth = stringWidth(character);
    if (suffixWidth + characterWidth > Math.max(1, maxWidth - 1)) break;
    suffix = `${character}${suffix}`;
    suffixWidth += characterWidth;
  }
  return `…${suffix}`;
}

export function formatTokens(value: number): string {
  if (!Number.isFinite(value) || value < 0) return '0';
  if (value < 1000) return String(Math.round(value));
  if (value < 1_000_000) {
    const thousands = value / 1000;
    return `${thousands >= 100 ? thousands.toFixed(0) : thousands.toFixed(1)}k`;
  }
  return `${(value / 1_000_000).toFixed(1)}M`;
}

export function shortenHome(path: string): string {
  const home = process.env.USERPROFILE ?? process.env.HOME ?? '';
  if (home && path.toLowerCase().startsWith(home.toLowerCase())) return `~${path.slice(home.length)}`;
  return path;
}

export function truncateMiddle(text: string, max: number): string {
  if (max <= 3 || text.length <= max) return text;
  const keep = max - 1;
  const left = Math.ceil(keep / 2);
  const right = Math.floor(keep / 2);
  return `${text.slice(0, left)}…${text.slice(text.length - right)}`;
}
