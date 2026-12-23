import React from 'react';
import { Box, Text } from 'ink';
import stringWidth from 'string-width';
import { layoutComposerInput } from './input-layout.js';
import { THEME } from './theme.js';

export function renderComposerInput(text: string, cursor: number, mask: boolean, availableWidth: number, height: number): React.ReactElement {
  const { lines, cursorRow } = layoutComposerInput(text, cursor, availableWidth);
  const maxVisibleLines = Math.max(1, Math.min(7, height - 12));
  const firstVisibleLine = Math.max(0, Math.min(cursorRow - maxVisibleLines + 1, lines.length - maxVisibleLines));
  const visibleLines = lines.slice(firstVisibleLine, firstVisibleLine + maxVisibleLines);

  return (
    <Box flexDirection="column">
      {visibleLines.map((line, index) => {
        const lineIndex = firstVisibleLine + index;
        const active = lineIndex === cursorRow;
        const prompt = lineIndex === 0 ? '❯ ' : lineIndex === firstVisibleLine && firstVisibleLine > 0 ? '↥ ' : '│ ';
        return (
          <Box key={`${lineIndex}-${line.startChar}`}>
            <Text color={active ? THEME.accent : THEME.muted} bold={active}>{prompt}</Text>
            {renderVisualInput(line.text, line.cursorCol, mask, active)}
          </Box>
        );
      })}
      {firstVisibleLine + visibleLines.length < lines.length ? (
        <Text dimColor>… 还有 {lines.length - firstVisibleLine - visibleLines.length} 行</Text>
      ) : null}
    </Box>
  );
}

function renderVisualInput(text: string, cursorCol: number, mask: boolean, showCursor: boolean): React.ReactNode {
  const chars = Array.from(text);
  const display = chars.map((char) => mask ? '•' : char);
  if (!showCursor) return <Text>{display.join('')}</Text>;
  let cursorIndex = chars.length;
  let cells = 0;
  if (cursorCol >= 0) {
    for (let index = 0; index < chars.length; index += 1) {
      const next = cells + stringWidth(chars[index]!);
      if (cursorCol < next) { cursorIndex = index; break; }
      cells = next;
    }
  }
  return <><Text>{display.slice(0, cursorIndex).join('')}</Text><Text inverse={showCursor}>{display[cursorIndex] ?? ' '}</Text><Text>{display.slice(cursorIndex + (cursorIndex < chars.length ? 1 : 0)).join('')}</Text></>;
}

export function moveCursorVertically(text: string, cursor: number, direction: -1 | 1): number {
  const chars = Array.from(text);
  const boundedCursor = Math.min(Math.max(0, cursor), chars.length);
  let lineStart = boundedCursor;
  while (lineStart > 0 && chars[lineStart - 1] !== '\n') lineStart -= 1;
  const column = boundedCursor - lineStart;

  if (direction < 0) {
    if (lineStart === 0) return boundedCursor;
    const previousEnd = lineStart - 1;
    let previousStart = previousEnd;
    while (previousStart > 0 && chars[previousStart - 1] !== '\n') previousStart -= 1;
    return previousStart + Math.min(column, previousEnd - previousStart);
  }

  let lineEnd = boundedCursor;
  while (lineEnd < chars.length && chars[lineEnd] !== '\n') lineEnd += 1;
  if (lineEnd === chars.length) return boundedCursor;
  const nextStart = lineEnd + 1;
  let nextEnd = nextStart;
  while (nextEnd < chars.length && chars[nextEnd] !== '\n') nextEnd += 1;
  return nextStart + Math.min(column, nextEnd - nextStart);
}

export function renderInput(text: string, cursor: number, mask: boolean, availableWidth: number, showCursor = true): React.ReactNode {
  const chars = Array.from(text);
  const at = Math.min(cursor, chars.length);
  const display = chars.map((char) => mask ? '•' : char);
  const cursorText = display[at] ?? ' ';
  let start = 0;
  let end = chars.length;
  let visibleWidth = (start > 0 ? stringWidth('…') : 0) + stringWidth(cursorText) + (end < chars.length ? stringWidth('…') : 0);
  for (let index = start; index < at; index += 1) visibleWidth += stringWidth(display[index]!);
  for (let index = at + 1; index < end; index += 1) visibleWidth += stringWidth(display[index]!);
  while (visibleWidth > availableWidth && (start < at || end > at + (at < chars.length ? 1 : 0))) {
    const leftDistance = at - start;
    const rightDistance = end - at;
    if (start < at && (end <= at + 1 || leftDistance >= rightDistance)) visibleWidth -= stringWidth(display[start++]!);
    else if (end > at + (at < chars.length ? 1 : 0)) visibleWidth -= stringWidth(display[--end]!);
    else break;
  }
  const left = display.slice(start, at).join('');
  const right = display.slice(at + 1, end).join('');

  return (
    <>
      {start > 0 ? <Text dimColor>…</Text> : null}
      <Text>{left}</Text>
      <Text inverse={showCursor}>{cursorText}</Text>
      <Text>{right}</Text>
      {end < chars.length ? <Text dimColor>…</Text> : null}
    </>
  );
}
