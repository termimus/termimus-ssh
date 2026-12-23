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
  /** Longer than `maxChars`: text is incomplete, do not highlight. */
  truncated: boolean;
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

const FAILED_SCAN_RETRIES = 4;

/**
 * Delay before retrying after `failures` scans in a row got no answer from
 * the matcher: 150, 300, 600, 1200 ms, then `null` (stop retrying on its
 * own; new output, scrolling or a settings change still start a scan).
 */
export function failedScanRetryDelay(failures: number): number | null {
  if (failures < 1 || failures > FAILED_SCAN_RETRIES) return null;
  return SCAN_INTERVAL_MS * 2 ** (failures - 1);
}

function appendRow(buf: CellSource, row: number, line: LogicalLine, maxChars: number): void {
  const bufLine = buf.getLine(row);
  if (!bufLine || line.truncated) return;
  if (line.text.length + bufLine.length > maxChars) {
    line.truncated = true;
    return;
  }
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
 * the head row of a wrapped line when `firstRow` falls inside one. A line
 * longer than `maxChars` is marked `truncated` and not read further, and
 * the walk back to its head stops after `maxChars` cells, so huge wrapped
 * lines (minified JSON, `cat` of a bundle) cost little on every scan.
 */
export function readLogicalLines(
  buf: CellSource,
  firstRow: number,
  lastRow: number,
  maxChars: number = Infinity
): LogicalLine[] {
  let row = firstRow;
  let headTooFar = false;
  let walked = 0;
  while (row > 0 && buf.getLine(row)?.isWrapped) {
    walked += buf.getLine(row - 1)?.length ?? 0;
    if (walked > maxChars) {
      headTooFar = true;
      break;
    }
    row--;
  }

  const out: LogicalLine[] = [];
  while (row <= lastRow && buf.getLine(row)) {
    const line: LogicalLine = { startRow: row, text: "", cells: [], truncated: headTooFar };
    headTooFar = false;
    appendRow(buf, row, line, maxChars);
    row++;
    while (buf.getLine(row)?.isWrapped) {
      if (line.truncated && row > lastRow) break;
      appendRow(buf, row, line, maxChars);
      row++;
    }
    if (line.truncated) {
      line.text = "";
      line.cells = [];
    }
    out.push(line);
  }
  return out;
}

/**
 * Turns text spans into per-row cell segments. With `keepExistingColors`,
 * a match is skipped entirely if a program already coloured any of its
 * cells (e.g. `ip a` colours an address but not its /24), so tokens are
 * never highlighted in fragments.
 */
export function spansToSegments(
  line: LogicalLine,
  spans: Span[],
  keepExistingColors: boolean
): Segment[] {
  const out: Segment[] = [];
  for (const span of spans) {
    if (keepExistingColors) {
      let colored = false;
      for (let i = span.start; i < span.end && i < line.cells.length; i++) {
        if (!line.cells[i].fgDefault) {
          colored = true;
          break;
        }
      }
      if (colored) continue;
    }
    let current: Segment | null = null;
    let lastCell: LogicalLine["cells"][number] | null = null;
    for (let i = span.start; i < span.end && i < line.cells.length; i++) {
      const cell = line.cells[i];
      if (cell === lastCell) continue; // same cell (surrogate pair, combining mark)
      lastCell = cell;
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
