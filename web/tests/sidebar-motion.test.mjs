import assert from "node:assert/strict";
import test from "node:test";
import { computeSidebarMoves } from "../src/sidebarMotion.ts";

const position = (y, visible = true) => ({ x: 0, y, visible });

test("computes deltas for stable rows that changed position", () => {
  const before = new Map([["a", position(10)], ["b", position(42)], ["c", position(74)]]);
  const after = new Map([["b", position(10)], ["c", position(42)], ["a", position(74)]]);
  assert.deepEqual(computeSidebarMoves(before, after), [
    { id: "b", x: 0, y: 32 },
    { id: "c", x: 0, y: 32 },
    { id: "a", x: 0, y: -64 },
  ]);
});

test("skips inserted, removed and offscreen rows", () => {
  const before = new Map([["a", position(10)], ["b", position(42, false)], ["gone", position(74)]]);
  const after = new Map([["a", position(10)], ["b", position(74)], ["new", position(42)]]);
  assert.deepEqual(computeSidebarMoves(before, after), []);
});

test("snaps when the moved row count exceeds the animation budget", () => {
  const before = new Map(Array.from({ length: 3 }, (_, index) => [`row-${index}`, position(index * 10)]));
  const after = new Map(Array.from({ length: 3 }, (_, index) => [`row-${index}`, position((index + 1) * 10)]));
  assert.deepEqual(computeSidebarMoves(before, after, 2), []);
});
