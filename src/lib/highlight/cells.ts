// Maps between the xterm buffer (rows of cells) and logical lines of text
// (wrapped rows joined), so matches survive wrapping and wide characters.
import type { Span } from "./types";

interface CellLike {
  getChars(): string;
  getWidth(): number;
  isFgDefault(): boolean;
}

/** The subset of xterm's `IBuffer` the highlighter reads. */
export interface CellSource {
  getLine(y: number):
    | { isWrapped: boolean; length: number; getCell(x: number): CellLike | undefined }
    | undefined;
}

export interface LogicalLine {
  startRow: number;
  text: string;
  /** `cells[i]` is the cell holding UTF-16 index `i` of `text`. */
  cells: Array<{ row: number; col: number; width: number; fgDefault: boolean }>;
}

export interface Segment {
  row: number;
  x: number;
  width: number;
  ruleId: string;
}

const FIRST_SCAN_DELAY_MS = 50;
const SCAN_INTERVAL_MS = 150;

/** First scan ≥ 50 ms after output, then at most one per 150 ms. */
export function nextScanDelay(now: number, lastScanAt: number): number {
  return Math.max(FIRST_SCAN_DELAY_MS, lastScanAt + SCAN_INTERVAL_MS - now);
}

function appendRow(buf: CellSource, row: number, line: LogicalLine): void {
  const bufLine = buf.getLine(row);
  if (!bufLine) return;
  // Trailing never-written cells carry no text.
  let end = bufLine.length;
  while (end > 0 && bufLine.getCell(end - 1)?.getChars() === "") end--;
  for (let x = 0; x < end; x++) {
    const cell = bufLine.getCell(x);
    if (!cell) continue;
    const width = cell.getWidth();
    if (width === 0) continue; // second half of a wide character
    const chars = cell.getChars() || " ";
    const info = { row, col: x, width, fgDefault: cell.isFgDefault() };
    line.text += chars;
    for (let i = 0; i < chars.length; i++) line.cells.push(info);
  }
}

/**
 * Reads the logical lines covering rows `firstRow..lastRow`, starting at
 * the head row of a wrapped line when `firstRow` falls inside one.
 */
export function readLogicalLines(
  buf: CellSource,
  firstRow: number,
  lastRow: number
): LogicalLine[] {
  let row = firstRow;
  while (row > 0 && buf.getLine(row)?.isWrapped) row--;

  const out: LogicalLine[] = [];
  while (row <= lastRow && buf.getLine(row)) {
    const line: LogicalLine = { startRow: row, text: "", cells: [] };
    appendRow(buf, row, line);
    row++;
    while (buf.getLine(row)?.isWrapped) {
      appendRow(buf, row, line);
      row++;
    }
    out.push(line);
  }
  return out;
}

/**
 * Turns text spans into per-row cell segments. With `keepExistingColors`,
 * cells that a program already coloured are left out.
 */
export function spansToSegments(
  line: LogicalLine,
  spans: Span[],
  keepExistingColors: boolean
): Segment[] {
  const out: Segment[] = [];
  for (const span of spans) {
    let current: Segment | null = null;
    let lastCell: LogicalLine["cells"][number] | null = null;
    for (let i = span.start; i < span.end && i < line.cells.length; i++) {
      const cell = line.cells[i];
      if (cell === lastCell) continue; // same cell (surrogate pair, combining mark)
      lastCell = cell;
      if (keepExistingColors && !cell.fgDefault) {
        current = null;
        continue;
      }
      if (current && current.row === cell.row && current.x + current.width === cell.col) {
        current.width += cell.width;
      } else {
        current = { row: cell.row, x: cell.col, width: cell.width, ruleId: span.ruleId };
        out.push(current);
      }
    }
  }
  return out;
}
