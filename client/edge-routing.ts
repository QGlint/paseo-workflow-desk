import type { Point } from "./drag.ts";

const turnCost = 14;
type Rect = { left: number; top: number; right: number; bottom: number };
type Axis = "x" | "y";
type Port = { edge: Point; lead: Point; axis: Axis };
type Step = { key: number; x: number; y: number; axis: Axis; cost: number; estimate: number; previous?: Step; start: Port };
type Span = { start: number; end: number };

function distance(a: Point, b: Point) {
  return Math.abs(a.x - b.x) + Math.abs(a.y - b.y);
}

function ports(p: Point, width: number, height: number, gap: number): Port[] {
  const fractions = gap === 1 ? [.5, .25, .75] : [.5];
  return fractions.flatMap((fraction): Port[] => {
    const x = p.x + width * fraction, y = p.y + height * fraction;
    return [
      { edge: { x: p.x, y }, lead: { x: p.x - gap, y }, axis: "x" },
      { edge: { x: p.x + width, y }, lead: { x: p.x + width + gap, y }, axis: "x" },
      { edge: { x, y: p.y }, lead: { x, y: p.y - gap }, axis: "y" },
      { edge: { x, y: p.y + height }, lead: { x, y: p.y + height + gap }, axis: "y" },
    ];
  });
}

function spansAt(rects: Iterable<Rect>, along: Axis, across: number) {
  const spans: Span[] = [];
  for (const r of rects) {
    if (along === "x" && r.top < across && across < r.bottom) spans.push({ start: r.left, end: r.right });
    if (along === "y" && r.left < across && across < r.right) spans.push({ start: r.top, end: r.bottom });
  }
  spans.sort((a, b) => a.start - b.start);
  const merged: Span[] = [];
  for (const span of spans) {
    const previous = merged.at(-1);
    if (previous && span.start < previous.end) previous.end = Math.max(previous.end, span.end);
    else merged.push(span);
  }
  return merged;
}

function clear(spans: Span[], from: number, to: number) {
  const left = Math.min(from, to), right = Math.max(from, to);
  let start = 0, end = spans.length;
  while (start < end) {
    const mid = (start + end) >> 1;
    if (spans[mid].end <= left) start = mid + 1; else end = mid;
  }
  return start === spans.length || spans[start].start >= right;
}

function queue() {
  const heap: Step[] = [];
  return {
    push(step: Step) {
      let index = heap.length;
      while (index > 0) {
        const parent = (index - 1) >> 1;
        if (heap[parent].estimate <= step.estimate) break;
        heap[index] = heap[parent]; index = parent;
      }
      heap[index] = step;
    },
    pop() {
      const first = heap[0], last = heap.pop();
      if (!last || !heap.length) return first;
      let index = 0;
      for (let child = 1; child < heap.length; child = index * 2 + 1) {
        if (child + 1 < heap.length && heap[child + 1].estimate < heap[child].estimate) child++;
        if (heap[child].estimate >= last.estimate) break;
        heap[index] = heap[child]; index = child;
      }
      heap[index] = last;
      return first;
    },
  };
}

function simplify(points: Point[]) {
  const path: Point[] = [];
  for (const point of points) {
    const last = path.at(-1), before = path.at(-2);
    if (last && distance(last, point) === 0) continue;
    if (last && before && ((before.x === last.x && last.x === point.x) || (before.y === last.y && last.y === point.y))) path.pop();
    path.push(point);
  }
  return path;
}

function nearby(values: number[], a: number, b: number) {
  const middle = (a + b) / 2;
  let left = 0, right = values.length;
  while (left < right) {
    const index = (left + right) >> 1;
    if (values[index] < middle) left = index + 1; else right = index;
  }
  return [...new Set([a, b, ...values.slice(Math.max(0, left - 2), left + 2), values[0], values.at(-1)!])];
}

function createGrid(points: ReadonlyMap<string, Point>, width: number, height: number, gap: number) {
  const rects = new Map<string, Rect>();
  const cardPorts = new Map<string, Port[]>();
  const xs = new Set<number>(), ys = new Set<number>();
  for (const [id, p] of points) {
    rects.set(id, { left: p.x - gap, top: p.y - gap, right: p.x + width + gap, bottom: p.y + height + gap });
    const allPorts = ports(p, width, height, gap);
    cardPorts.set(id, allPorts);
    for (const { lead } of allPorts) { xs.add(lead.x); ys.add(lead.y); }
  }
  const columns = [...xs].sort((a, b) => a - b), rows = [...ys].sort((a, b) => a - b);
  const column = new Map(columns.map((x, index) => [x, index])), row = new Map(rows.map((y, index) => [y, index]));
  const horizontal = new Map<number, Span[]>(), vertical = new Map<number, Span[]>();
  const openPorts = new Map<string, Port[]>();
  function usable(id: string) {
    const cached = openPorts.get(id);
    if (cached) return cached;
    const others = [...rects].filter(([other]) => other !== id).map(([, rect]) => rect);
    const result = (cardPorts.get(id) ?? []).filter(({ edge, lead, axis }) => axis === "x"
      ? clear(spansAt(others, axis, edge.y), edge.x, lead.x) : clear(spansAt(others, axis, edge.x), edge.y, lead.y));
    openPorts.set(id, result);
    return result;
  }

  function canTravel(axis: Axis, across: number, from: number, to: number) {
    const cache = axis === "x" ? horizontal : vertical;
    let spans = cache.get(across);
    if (!spans) { spans = spansAt(rects.values(), axis, across); cache.set(across, spans); }
    return clear(spans, from, to);
  }

  function simpleRoute(starts: Port[], ends: Port[]) {
    let best: Point[] | undefined;
    let cost = Infinity;
    function consider(start: Port, end: Port, leadPath: Point[]) {
      const length = distance(start.lead, end.lead);
      if (length >= cost) return;
      for (let i = 1; i < leadPath.length; i++) {
        const a = leadPath[i - 1], b = leadPath[i];
        if (a.x === b.x && a.y === b.y) continue;
        if (!(a.y === b.y ? canTravel("x", a.y, a.x, b.x) : canTravel("y", a.x, a.y, b.y))) return;
      }
      const path = simplify([start.edge, ...leadPath, end.edge]);
      const score = path.slice(1).reduce((total, point, index) => total + distance(path[index], point), 0) + turnCost * (path.length - 2);
      if (score < cost) { cost = score; best = path; }
    }
    for (const start of starts) {
      for (const end of ends) {
        const a = start.lead, b = end.lead;
        consider(start, end, [a, { x: a.x, y: b.y }, b]);
        consider(start, end, [a, { x: b.x, y: a.y }, b]);
        for (const x of nearby(columns, a.x, b.x)) consider(start, end, [a, { x, y: a.y }, { x, y: b.y }, b]);
        for (const y of nearby(rows, a.y, b.y)) consider(start, end, [a, { x: a.x, y }, { x: b.x, y }, b]);
      }
    }
    return best;
  }

  return (source: string, target: string) => {
    const starts = usable(source), ends = usable(target);
    if (!starts.length || !ends.length || source === target) return;
    const simple = simpleRoute(starts, ends);
    if (simple) return simple;
    const goals = new Map(ends.map((port) => [row.get(port.lead.y)! * columns.length + column.get(port.lead.x)!, port]));
    const pending = queue();
    const best = new Map<number, number>();
    function discover(x: number, y: number, axis: Axis, cost: number, start: Port, previous?: Step) {
      const key = (y * columns.length + x) * 2 + Number(axis === "y");
      if (cost >= (best.get(key) ?? Infinity)) return;
      best.set(key, cost);
      const point = { x: columns[x], y: rows[y] };
      const remaining = Math.min(...ends.map(({ lead }) => distance(lead, point)));
      pending.push({ key, x, y, axis, cost, estimate: cost + remaining, start, previous });
    }
    for (const port of starts) discover(column.get(port.lead.x)!, row.get(port.lead.y)!, port.axis, 0, port);
    let finish: { step: Step; port: Port; cost: number } | undefined;
    for (let step = pending.pop(); step; step = pending.pop()) {
      if (finish && step.estimate >= finish.cost) break;
      if (step.cost !== best.get(step.key)) continue;
      const goal = goals.get(step.y * columns.length + step.x);
      if (goal) {
        const cost = step.cost + (goal.axis === step.axis ? 0 : turnCost);
        if (!finish || cost < finish.cost) finish = { step, port: goal, cost };
      }
      const x = columns[step.x], y = rows[step.y];
      for (const advance of [-1, 1]) {
        const columnIndex = step.x + advance, rowIndex = step.y + advance;
        const nextX = columns[columnIndex], nextY = rows[rowIndex];
        if (nextX !== undefined && canTravel("x", y, x, nextX)) {
          discover(columnIndex, step.y, "x", step.cost + Math.abs(x - nextX) + (step.axis === "x" ? 0 : turnCost), step.start, step);
        }
        if (nextY !== undefined && canTravel("y", x, y, nextY)) {
          discover(step.x, rowIndex, "y", step.cost + Math.abs(y - nextY) + (step.axis === "y" ? 0 : turnCost), step.start, step);
        }
      }
    }
    if (!finish) return;
    const path = [finish.port.edge];
    for (let step: Step | undefined = finish.step; step; step = step.previous) path.push({ x: columns[step.x], y: rows[step.y] });
    path.push(finish.step.start.edge);
    return simplify(path.reverse());
  };
}

export function routeCanvasEdges(points: ReadonlyMap<string, Point>, width: number, height: number,
  lines: readonly { id: string; source: string; target: string }[]) {
  const comfortable = createGrid(points, width, height, 8);
  let narrow: ReturnType<typeof createGrid> | undefined;
  const result = new Map<string, Point[]>();
  for (const { id, source, target } of lines) {
    if (!points.has(source) || !points.has(target)) continue;
    const path = comfortable(source, target) ?? (narrow ??= createGrid(points, width, height, 1))(source, target);
    if (path && path.length > 1) result.set(id, path);
  }
  return result;
}
