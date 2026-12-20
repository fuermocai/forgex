import stringWidth from 'string-width';

export interface ComposerVisualLine { text: string; startChar: number; endChar: number; cursorCol: number }
export interface ComposerLayout { lines: ComposerVisualLine[]; cursorRow: number }

/** Wrap composer text by terminal display cells; cursor offsets use Unicode code points. */
export function layoutComposerInput(text: string, cursor: number, width: number): ComposerLayout {
  const chars = Array.from(text);
  const boundedCursor = Math.max(0, Math.min(cursor, chars.length));
  const maxCells = Math.max(1, Math.floor(width));
  const lines: ComposerVisualLine[] = [];
  let cursorRow = 0;
  const addLine = (start: number, end: number) => {
    const cursorCol = boundedCursor >= start && boundedCursor <= end
      ? stringWidth(chars.slice(start, boundedCursor).join('')) : -1;
    lines.push({ text: chars.slice(start, end).join(''), startChar: start, endChar: end, cursorCol });
    if (cursorCol >= 0) cursorRow = lines.length - 1;
  };

  let logicalStart = 0;
  while (logicalStart <= chars.length) {
    let logicalEnd = logicalStart;
    while (logicalEnd < chars.length && chars[logicalEnd] !== '\n') logicalEnd += 1;
    if (logicalStart === logicalEnd) addLine(logicalStart, logicalEnd);
    else {
      let start = logicalStart;
      let cells = 0;
      for (let index = logicalStart; index < logicalEnd; index += 1) {
        const charCells = Math.max(0, stringWidth(chars[index]!));
        if (cells > 0 && cells + charCells > maxCells) { addLine(start, index); start = index; cells = 0; }
        cells += charCells;
      }
      addLine(start, logicalEnd);
    }
    if (logicalEnd === chars.length) break;
    logicalStart = logicalEnd + 1;
  }
  return { lines, cursorRow };
}
