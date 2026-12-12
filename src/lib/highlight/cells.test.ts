import { test, expect } from "bun:test";
import {
  readLogicalLines,
  spansToSegments,
  nextScanDelay,
  failedScanRetryDelay,
  type CellSource,
} from "./cells";

interface FakeRow {
  text: string;
  wrapped?: boolean;
  /** Cell columns whose foreground is not default. */
  colored?: number[];
}

/** Builds a fake xterm buffer. Each grapheme in `text` is one cell; wide
 *  characters (CJK, emoji) take a width-2 cell followed by a width-0 cell. */
function fakeBuffer(rows: FakeRow[]): CellSource {
  const lines = rows.map((row) => {
    const cells: Array<{ chars: string; width: number }> = [];
    const seg = new Intl.Segmenter(undefined, { granularity: "grapheme" });
    for (const { segment } of seg.segment(row.text)) {
      const cp = segment.codePointAt(0)!;
      const wide = cp >= 0x1100 && (cp <= 0x115f || cp >= 0x2e80);
      cells.push({ chars: segment, width: wide ? 2 : 1 });
      if (wide) cells.push({ chars: "", width: 0 });
    }
    const colored = new Set(row.colored ?? []);
    return {
      isWrapped: !!row.wrapped,
      length: cells.length,
      getCell: (x: number) =>
        x < cells.length
          ? {
              getChars: () => cells[x].chars,
              getWidth: () => cells[x].width,
              isFgDefault: () => !colored.has(x),
            }
          : undefined,
    };
  });
  return { getLine: (y: number) => lines[y] };
}

const span = (text: string, word: string, ruleId = "r") => {
  const start = text.indexOf(word);
  return { start, end: start + word.length, ruleId };
};

test("joins wrapped rows and splits segments at the row boundary", () => {
  const buf = fakeBuffer([{ text: "Connection ref" }, { text: "used", wrapped: true }]);
  const [line] = readLogicalLines(buf, 0, 1);
  expect(line.text).toBe("Connection refused");
  expect(line.startRow).toBe(0);
  expect(spansToSegments(line, [span(line.text, "refused")], true)).toEqual([
    { row: 0, x: 11, width: 3, ruleId: "r" },
    { row: 1, x: 0, width: 4, ruleId: "r" },
  ]);
});

test("reflow: same text split at another column", () => {
  const buf = fakeBuffer([{ text: "Connection refu" }, { text: "sed", wrapped: true }]);
  const [line] = readLogicalLines(buf, 0, 1);
  expect(spansToSegments(line, [span(line.text, "refused")], true)).toEqual([
    { row: 0, x: 11, width: 4, ruleId: "r" },
    { row: 1, x: 0, width: 3, ruleId: "r" },
  ]);
});

test("wide chars shift the cell column", () => {
  const buf = fakeBuffer([{ text: "日本 error" }]);
  const [line] = readLogicalLines(buf, 0, 0);
  expect(line.text).toBe("日本 error");
  expect(spansToSegments(line, [span(line.text, "error")], true)).toEqual([
    { row: 0, x: 5, width: 5, ruleId: "r" },
  ]);
});

test("emoji surrogate pair", () => {
  const buf = fakeBuffer([{ text: "😀 10.0.0.1" }]);
  const [line] = readLogicalLines(buf, 0, 0);
  expect(spansToSegments(line, [span(line.text, "10.0.0.1")], true)).toEqual([
    { row: 0, x: 3, width: 8, ruleId: "r" },
  ]);
});

test("combining mark stays in one cell", () => {
  const buf = fakeBuffer([{ text: "é error" }]);
  const [line] = readLogicalLines(buf, 0, 0);
  expect(spansToSegments(line, [span(line.text, "error")], true)).toEqual([
    { row: 0, x: 2, width: 5, ruleId: "r" },
  ]);
});

test("keepExistingColors leaves a whole match alone if a program coloured any of it", () => {
  // `ip a` colours 192.168.1.1 itself but not the /24 after it.
  const text = "inet 192.168.1.1/24 scope";
  const colored = Array.from({ length: 11 }, (_, i) => 5 + i);
  const buf = fakeBuffer([{ text, colored }]);
  const [line] = readLogicalLines(buf, 0, 0);
  const spans = [span(text, "192.168.1.1/24")];
  expect(spansToSegments(line, spans, true)).toEqual([]);
  expect(spansToSegments(line, spans, false)).toEqual([
    { row: 0, x: 5, width: 14, ruleId: "r" },
  ]);
});

test("keepExistingColors keeps matches with no coloured cells", () => {
  const buf = fakeBuffer([{ text: "ab error", colored: [0, 1] }]);
  const [line] = readLogicalLines(buf, 0, 0);
  expect(spansToSegments(line, [span(line.text, "error")], true)).toEqual([
    { row: 0, x: 3, width: 5, ruleId: "r" },
  ]);
});

test("firstRow inside a wrapped line starts at its head row", () => {
  const buf = fakeBuffer([
    { text: "first" },
    { text: "Connection ref" },
    { text: "used", wrapped: true },
    { text: "next" },
  ]);
  const lines = readLogicalLines(buf, 2, 2);
  expect(lines.map((l) => [l.startRow, l.text])).toEqual([[1, "Connection refused"]]);
});

test("reads several logical lines up to lastRow", () => {
  const buf = fakeBuffer([{ text: "a" }, { text: "b" }, { text: "c" }]);
  expect(readLogicalLines(buf, 0, 1).map((l) => l.text)).toEqual(["a", "b"]);
});

test("nextScanDelay", () => {
  expect(nextScanDelay(20_000, 10_000)).toBe(50);
  expect(nextScanDelay(10_020, 10_000)).toBe(130);
});

/** A buffer of `rows` rows × `cols` "x" cells, every row after the first
 *  wrapped (one huge logical line), counting cell reads. */
function hugeLine(rows: number, cols: number) {
  const counts = { cells: 0, lines: 0 };
  const line = (y: number) => ({
    isWrapped: y > 0,
    length: cols,
    getCell: (x: number) => {
      counts.cells++;
      return x < cols
        ? { getChars: () => "x", getWidth: () => 1, isFgDefault: () => true }
        : undefined;
    },
  });
  const buf: CellSource = {
    getLine: (y: number) => {
      counts.lines++;
      return y >= 0 && y < rows ? line(y) : undefined;
    },
  };
  return { buf, counts };
}

test("a logical line over maxChars is marked truncated and not read in full", () => {
  const { buf, counts } = hugeLine(1000, 100); // 100k chars
  const lines = readLogicalLines(buf, 0, 0, 2000);
  expect(lines).toHaveLength(1);
  expect(lines[0].truncated).toBe(true);
  expect(counts.cells).toBeLessThan(5000);
});

test("the walk back to a far head row is bounded", () => {
  const { buf, counts } = hugeLine(5000, 100);
  const lines = readLogicalLines(buf, 4990, 4995, 2000);
  expect(lines.every((l) => l.truncated)).toBe(true);
  expect(counts.lines).toBeLessThan(200);
  expect(counts.cells).toBeLessThan(5000);
});

test("short lines are not truncated", () => {
  const { buf } = hugeLine(3, 10);
  const [line] = readLogicalLines(buf, 0, 2, 2000);
  expect(line.truncated).toBe(false);
  expect(line.text).toHaveLength(30);
});

test("failed scans are retried with growing gaps, then not on their own", () => {
  expect([1, 2, 3, 4, 5, 50].map(failedScanRetryDelay)).toEqual([150, 300, 600, 1200, null, null]);
  expect(failedScanRetryDelay(0)).toBeNull();
});
