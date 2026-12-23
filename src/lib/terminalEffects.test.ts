import { expect, test } from "bun:test";
import { WARP_MS, isWarpJump, warpQuad, shineBand, SHINE_SLANT, type Rect, selectionRects } from "./terminalEffects";

const cell = (col: number, row: number): Rect => ({ x: col * 10, y: row * 20, w: 10, h: 20 });

test("typing and moving one line do not leave a trail", () => {
  expect(isWarpJump(cell(5, 5), cell(6, 5), 20)).toBe(false);
  expect(isWarpJump(cell(5, 5), cell(5, 6), 20)).toBe(false);
  expect(isWarpJump(cell(5, 5), cell(15, 5), 20)).toBe(true);
  expect(isWarpJump(cell(5, 5), cell(5, 7), 20)).toBe(true);
});

test("the trail starts at the old cursor and ends at the new one", () => {
  const from = cell(2, 9);
  const to = cell(30, 1);
  const [tl, , br] = warpQuad(from, to, 0);
  expect([tl[1], br[1]]).toEqual([from.y, from.y + from.h]);
  expect((tl[0] + br[0]) / 2).toBeCloseTo(from.x + from.w / 2);
  const end = warpQuad(from, to, WARP_MS);
  expect([end[0][1], end[2][1]]).toEqual([to.y, to.y + to.h]);
  expect((end[0][0] + end[2][0]) / 2).toBeCloseTo(to.x + to.w / 2);
});

test("the edge facing the direction of travel leads", () => {
  const width = (q: [number, number][]) => q[1][0] - q[0][0];
  const right = warpQuad(cell(0, 0), cell(40, 0), 40);
  expect(right[1][0]).toBeCloseTo(409.5);
  expect(width(right)).toBeGreaterThan(100);
  const left = warpQuad(cell(40, 0), cell(0, 0), 40);
  expect(left[0][0]).toBeCloseTo(0.5);
  expect(width(left)).toBeGreaterThan(100);
  const down = warpQuad(cell(3, 0), cell(3, 20), 40);
  expect(down[2][1]).toBeCloseTo(420);
  expect(down[0][1]).toBeLessThan(300);
});

test("the light starts and ends outside the selection", () => {
  for (const [w, h] of [[8, 19], [600, 57], [1600, 900]]) {
    const start = shineBand(w, h, 0);
    const end = shineBand(w, h, 1);
    expect(start.center + start.reach).toBeCloseTo(0);
    expect(end.center - end.reach).toBeCloseTo(w + h * SHINE_SLANT);
  }
});

test("a selection covers full middle rows and only its visible part", () => {
  const range = { start: { x: 5, y: 10 }, end: { x: 3, y: 12 } };
  expect(selectionRects(range, 10, 80, 24)).toEqual([
    { x: 5, y: 0, w: 75, h: 1 },
    { x: 0, y: 1, w: 80, h: 1 },
    { x: 0, y: 2, w: 3, h: 1 },
  ]);
  expect(selectionRects(range, 11, 80, 1)).toEqual([{ x: 0, y: 0, w: 80, h: 1 }]);
  expect(selectionRects(range, 20, 80, 24)).toEqual([]);
  // Ends before the first column of its last row.
  expect(selectionRects({ start: { x: 5, y: 10 }, end: { x: 0, y: 11 } }, 10, 80, 24)).toHaveLength(1);
});
