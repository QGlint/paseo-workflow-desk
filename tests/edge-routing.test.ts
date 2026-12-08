import assert from "node:assert/strict";
import test from "node:test";
import { routeCanvasEdges } from "../client/edge-routing.ts";

const size = 40;
const edge = { id: "link", source: "start", target: "end" };

function verifyLayout(cards: Record<string, { x: number; y: number }>) {
  const path = routeCanvasEdges(new Map(Object.entries(cards)), size, size, [edge]).get(edge.id);
  assert.ok(path, "connection has a route");
  for (let i = 1; i < path.length; i++) {
    const a = path[i - 1], b = path[i];
    assert.ok((a.x === b.x) !== (a.y === b.y), "segment is horizontal or vertical and has nonzero length");
    for (const [id, { x, y }] of Object.entries(cards)) {
      const crosses = a.y === b.y
        ? y < a.y && a.y < y + size && Math.max(a.x, b.x) > x && Math.min(a.x, b.x) < x + size
        : x < a.x && a.x < x + size && Math.max(a.y, b.y) > y && Math.min(a.y, b.y) < y + size;
      assert.ok(!crosses, `segment ${i} avoids ${id}`);
    }
  }
  for (const [point, card] of [[path[0], cards.start], [path.at(-1)!, cards.end]] as const) {
    const x = point.x - card.x, y = point.y - card.y;
    assert.ok(x >= 0 && x <= size && y >= 0 && y <= size && [x, y].some((value) => value === 0 || value === size));
  }
  return path;
}

test("an unobstructed link stays straight and reroutes around a card moved into its path", () => {
  const start = { x: 0, y: 40 }, end = { x: 180, y: 40 };
  assert.equal(verifyLayout({ start, end, obstacle: { x: 80, y: 110 } }).length, 2);
  assert.ok(verifyLayout({ start, end, obstacle: { x: 80, y: 40 } }).length > 2);
});

test("parent links bypass intervening rows and use narrower gaps when ports are crowded", () => {
  verifyLayout({ start: { x: 20, y: 0 }, end: { x: 110, y: 190 },
    firstRow: { x: 20, y: 65 }, secondRow: { x: 20, y: 128 }, secondSibling: { x: 92, y: 128 } });
  verifyLayout({ start: { x: 80, y: 80 }, end: { x: 240, y: 80 },
    top: { x: 80, y: 36 }, bottom: { x: 80, y: 124 }, left: { x: 36, y: 80 }, right: { x: 124, y: 80 } });
  verifyLayout({ start: { x: 80, y: 80 }, end: { x: 240, y: 80 },
    top: { x: 94, y: 43 }, bottom: { x: 94, y: 117 }, left: { x: 43, y: 94 }, right: { x: 117, y: 94 } });
});
