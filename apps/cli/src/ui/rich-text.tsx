import React from 'react';
import { Box, Text } from 'ink';
import { THEME } from './theme.js';

/** Renders the Markdown blocks commonly produced in agent replies. */
export function RichText({ text }: { text: string }): React.ReactElement {
  const nodes: React.ReactNode[] = [];
  const lines = text.split('\n');
  const tableContinuationLines = new Set<number>();
  let inCode = false;
  let language = '';

  lines.forEach((line, index) => {
    if (tableContinuationLines.has(index)) return;
    const fence = line.trimStart().match(/^```(.*)$/);
    if (fence) {
      if (!inCode) {
        inCode = true;
        language = fence[1]?.trim() ?? '';
        nodes.push(
          <Text key={index} dimColor>
            ┌─ {language || 'code'}
          </Text>,
        );
      } else {
        inCode = false;
        language = '';
        nodes.push(
          <Text key={index} dimColor>
            └─
          </Text>,
        );
      }
      return;
    }
    if (inCode) {
      nodes.push(
        <Box key={index}>
          <Text dimColor>│ </Text>
          <Text color={THEME.muted}>{line || ' '}</Text>
        </Box>,
      );
      return;
    }
    const nextLine = lines[index + 1] ?? '';
    if (line.includes('|') && isMarkdownTableSeparator(nextLine)) {
      const tableRows: string[][] = [splitMarkdownTableRow(line)];
      tableContinuationLines.add(index + 1);
      let rowIndex = index + 2;
      while (rowIndex < lines.length && (lines[rowIndex] ?? '').includes('|')) {
        tableRows.push(splitMarkdownTableRow(lines[rowIndex] ?? ''));
        tableContinuationLines.add(rowIndex);
        rowIndex += 1;
      }
      const columnCount = Math.max(...tableRows.map((row) => row.length));
      const widths = Array.from({ length: columnCount }, (_, column) => Math.min(30, Math.max(3, ...tableRows.map((row) => terminalWidth(row[column] ?? '')))));
      tableRows.forEach((row, rowOffset) => {
        const cells = widths.map((width, column) => {
          const value = row[column] ?? '';
          const padding = Math.max(0, width - terminalWidth(value));
          return <React.Fragment key={column}><Text>{renderInline(value)}</Text><Text>{' '.repeat(padding)}</Text></React.Fragment>;
        });
        nodes.push(
          <Box key={`table-${index}-${rowOffset}`}>
            <Text color={THEME.muted}>│ </Text>{cells.map((cell, cellIndex) => <React.Fragment key={cellIndex}>{cell}<Text color={THEME.muted}> │ </Text></React.Fragment>)}
          </Box>,
        );
        if (rowOffset === 0) {
          nodes.push(<Text key={`table-rule-${index}`} color={THEME.muted}>{`├${widths.map((width) => `─${'─'.repeat(width)}─┼`).join('')} `}</Text>);
        }
      });
      return;
    }
    const heading = line.match(/^\s{0,3}(#{1,6})\s+(.+?)\s*#*\s*$/);
    if (heading) {
      nodes.push(
        <Text key={index} color={THEME.accent} bold>
          {renderInline(heading[2] ?? '')}
        </Text>,
      );
      return;
    }
    if (/^\s{0,3}(?:(?:-{3,})|(?:\*{3,})|(?:_{3,}))\s*$/.test(line)) {
      nodes.push(
        <Text key={index} color={THEME.muted}>────────────────────────────────</Text>,
      );
      return;
    }
    const quote = line.match(/^\s{0,3}>\s?(.*)$/);
    if (quote) {
      nodes.push(
        <Box key={index}>
          <Text color={THEME.muted}>│ </Text>
          <Text dimColor>{renderInline(quote[1] ?? '')}</Text>
        </Box>,
      );
      return;
    }
    const list = line.match(/^(\s*)([-*+]\s+|•\s*|\d+[.)]\s+)(.*)$/);
    if (list) {
      const indent = Math.min(8, Math.floor(Array.from(list[1] ?? '').length / 2));
      const marker = (list[2] ?? '•').trim();
      const content = list[3] ?? '';
      nodes.push(
        <Box key={index} paddingLeft={indent}>
          <Text color={THEME.accent}>{/^\d/.test(marker) ? `${marker} ` : '• '}</Text>
          <Text>{renderInline(content)}</Text>
        </Box>,
      );
      return;
    }
    if (line.trim() === '') {
      nodes.push(<Text key={index}> </Text>);
      return;
    }
    nodes.push(<Text key={index}>{renderInline(line)}</Text>);
  });

  return <Box flexDirection="column">{nodes}</Box>;
}

function isMarkdownTableSeparator(line: string): boolean {
  const cells = splitMarkdownTableRow(line);
  return cells.length > 0 && cells.every((cell) => /^:?-{3,}:?$/.test(cell.trim()));
}

function splitMarkdownTableRow(line: string): string[] {
  return line.trim().replace(/^\|/, '').replace(/\|$/, '').split('|').map((cell) => cell.trim());
}

function terminalWidth(value: string): number {
  return Array.from(value).reduce((width, character) => {
    const codePoint = character.codePointAt(0) ?? 0;
    return width + (codePoint >= 0x1100 && (codePoint <= 0x115f || codePoint === 0x2329 || codePoint === 0x232a || (codePoint >= 0x2e80 && codePoint <= 0xa4cf) || (codePoint >= 0xac00 && codePoint <= 0xd7a3) || (codePoint >= 0xf900 && codePoint <= 0xfaff) || (codePoint >= 0xfe10 && codePoint <= 0xfe19) || (codePoint >= 0xfe30 && codePoint <= 0xfe6f) || (codePoint >= 0xff00 && codePoint <= 0xff60) || (codePoint >= 0xffe0 && codePoint <= 0xffe6)) ? 2 : 1);
  }, 0);
}

function renderInline(text: string): React.ReactNode[] {
  const tokens = /(`[^`\n]+`|\*\*[^*\n]+\*\*|__[^_\n]+__|~~[^~\n]+~~|\[[^\]\n]+\]\([^)\n]+\)|\*[^*\n]+\*|_[^_\n]+_)/g;
  const nodes: React.ReactNode[] = [];
  let offset = 0;
  let tokenIndex = 0;

  for (const match of text.matchAll(tokens)) {
    const part = match[0];
    const index = match.index ?? 0;
    if (index > offset) nodes.push(<Text key={tokenIndex++}>{text.slice(offset, index)}</Text>);

    if (part.startsWith('`')) {
      nodes.push(<Text key={tokenIndex++} color={THEME.accent}>{part.slice(1, -1)}</Text>);
    } else if (part.startsWith('**') || part.startsWith('__')) {
      nodes.push(<Text key={tokenIndex++} bold>{part.slice(2, -2)}</Text>);
    } else if (part.startsWith('~~')) {
      nodes.push(<Text key={tokenIndex++} dimColor>{part.slice(2, -2)}</Text>);
    } else if (part.startsWith('[')) {
      const link = part.match(/^\[([^\]]+)\]\(([^)]+)\)$/);
      nodes.push(
        <Text key={tokenIndex++}>
          {link?.[1] ?? part}{link?.[2] ? <Text dimColor> ({link[2]})</Text> : null}
        </Text>,
      );
    } else {
      nodes.push(<Text key={tokenIndex++} italic>{part.slice(1, -1)}</Text>);
    }
    offset = index + part.length;
  }

  if (offset < text.length) nodes.push(<Text key={tokenIndex}>{text.slice(offset)}</Text>);
  return nodes;
}
