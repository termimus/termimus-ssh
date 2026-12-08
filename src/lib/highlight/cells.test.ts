import { test, expect } from "bun:test";
import {
  readLogicalLines,
  spansToSegments,
  nextScanDelay,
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

test("keepExistingColors skips cells a program coloured", () => {
  const buf = fakeBuffer([{ text: "abcdef", colored: [2, 3] }]);
  const [line] = readLogicalLines(buf, 0, 0);
  const spans = [{ start: 0, end: 6, ruleId: "r" }];
  expect(spansToSegments(line, spans, true)).toEqual([
    { row: 0, x: 0, width: 2, ruleId: "r" },
    { row: 0, x: 4, width: 2, ruleId: "r" },
  ]);
  expect(spansToSegments(line, spans, false)).toEqual([{ row: 0, x: 0, width: 6, ruleId: "r" }]);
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
