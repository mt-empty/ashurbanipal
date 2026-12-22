// ==== Schema diagram: layered layout ====
// Boxes sit in levels from left to right, each to the right of the tables it
// references. A link that passes a level gets a slot of its own there, so every
// curve stays in the gap between two levels and no link runs behind a box.

/** A box to place. */
export interface DiagramBoxSize {
  width: number;
  height: number;
}

/** A link to route; `fromY` and `toY` are offsets from the top of each end's box. */
export interface DiagramLink {
  from: number;
  to: number;
  fromY: number;
  toY: number;
}

export interface DiagramPoint {
  x: number;
  y: number;
}

/** A placed box. All the boxes of a level share its width. */
export interface PlacedDiagramBox extends DiagramPoint, DiagramBoxSize {}

export interface DiagramLayout {
  width: number;
  height: number;
  boxes: PlacedDiagramBox[];
  // Per link, from its `from` end to its `to` end: points 0-1 are a curve in a
  // gap, 1-2 a level line across a slot, 2-3 a curve, and so on. A link from a
  // box to itself has its two ends only.
  routes: DiagramPoint[][];
}

const BOX_GAP = 22;
const SLOT_GAP = 9;
const GROUP_GAP = 48;
const MARGIN = 28;
const LEVEL_GAP_MIN = 60;
const LEVEL_GAP_MAX = 180;
const ORDER_STARTS = 8;
const ORDER_SWEEPS = 12;
const ALIGN_SWEEPS = 10;
// Width over height the groups are packed towards: a wide dialog's.
const ASPECT = 1.7;

// A box or a slot in one level. `order` is its place there, from the top, and
// `wanted` the place the current sweep would give it.
interface Vertex {
  box: number | null;
  level: number;
  order: number;
  wanted: number;
  height: number;
  y: number;
  left: Port[];
  right: Port[];
}

// One end of a one-level piece of a link: the vertex at the far end, with where
// the piece meets each (`near` is on the vertex holding this port).
interface Port {
  near: number;
  other: Vertex;
  far: number;
}

const average = (ns: readonly number[]): number => ns.reduce((sum, n) => sum + n, 0) / ns.length;

/** Connected groups of boxes, each in index order. */
function connectedGroups(boxCount: number, links: readonly DiagramLink[]): number[][] {
  const parent = Array.from({ length: boxCount }, (_, i) => i);
  const root = (i: number): number => {
    while (parent[i] !== i) {
      parent[i] = parent[parent[i]];
      i = parent[i];
    }
    return i;
  };
  for (const l of links) parent[root(l.from)] = root(l.to);
  const groups = new Map<number, number[]>();
  parent.forEach((_, i) => {
    const r = root(i);
    const group = groups.get(r);
    if (group) group.push(i);
    else groups.set(r, [i]);
  });
  return [...groups.values()];
}

/** The members, each after every table it references, except where a cycle of references makes that impossible. */
function referencedFirst(members: readonly number[], links: readonly DiagramLink[]): number[] {
  const references = new Map<number, number[]>(members.map((m) => [m, []]));
  for (const l of links) references.get(l.from)?.push(l.to);
  const order: number[] = [];
  const visited = new Set<number>();
  const visit = (m: number): void => {
    if (visited.has(m)) return;
    visited.add(m);
    references.get(m)?.forEach(visit);
    order.push(m);
  };
  members.forEach(visit);
  return order;
}

/** Level per box: one past the furthest `low` it is paired with. `order` holds each pair's `low` before its `high`. */
function assignLevels(order: readonly number[], pairs: readonly [low: number, high: number][]): Map<number, number> {
  const level = new Map(order.map((m) => [m, 0]));
  const levelOf = (m: number): number => level.get(m) as number;
  const referrers = new Map<number, number[]>(order.map((m) => [m, []]));
  for (const [low, high] of pairs) referrers.get(low)?.push(high);
  for (const [low, highs] of referrers) {
    for (const high of highs) level.set(high, Math.max(levelOf(high), levelOf(low) + 1));
  }
  // A table that references nothing moves next to its nearest referrer, which shortens its links.
  for (const [m, highs] of referrers) {
    if (levelOf(m) === 0 && highs.length) level.set(m, Math.min(...highs.map(levelOf)) - 1);
  }
  return level;
}

// Where a port sits in its level, as the vertex's place plus how far down the vertex it is.
const portPlace = (v: Vertex, offset: number): number => v.order + offset / (v.height + 1);

/** How many pairs of pieces cross between this level and the one to its left. */
function crossingsLeftOf(level: readonly Vertex[]): number {
  // The level is in order, so a piece's rank at its right end is its place in this list.
  const pieces = level.flatMap((v) =>
    v.left
      .map((p) => ({ near: p.near, left: portPlace(p.other, p.far), rank: 0 }))
      .sort((a, b) => a.near - b.near || a.left - b.left),
  );
  pieces.forEach((p, i) => {
    p.rank = i + 1;
  });
  pieces.sort((a, b) => a.left - b.left || a.rank - b.rank);
  // A Fenwick tree over the ranks seen so far.
  const seen = new Array<number>(pieces.length + 1).fill(0);
  let crossings = 0;
  pieces.forEach(({ rank }, i) => {
    let notBelow = 0;
    for (let r = rank; r > 0; r -= r & -r) notBelow += seen[r];
    crossings += i - notBelow;
    for (let r = rank; r < seen.length; r += r & -r) seen[r]++;
  });
  return crossings;
}

const numberLevel = (level: Vertex[]): void => {
  level.forEach((v, i) => {
    v.order = i;
  });
};

// How many pieces cross when `upper` sits directly above `lower`.
function crossingsBetween(upper: Vertex, lower: Vertex): number {
  let n = 0;
  for (const side of ["left", "right"] as const) {
    const places = lower[side].map((p) => portPlace(p.other, p.far));
    for (const p of upper[side]) {
      const place = portPlace(p.other, p.far);
      for (const q of places) if (q < place) n++;
    }
  }
  return n;
}

function swapCrossedNeighbours(level: Vertex[]): void {
  for (let i = 0; i + 1 < level.length; i++) {
    const [a, b] = [level[i], level[i + 1]];
    if (crossingsBetween(b, a) < crossingsBetween(a, b)) [level[i], level[i + 1]] = [b, a];
  }
  numberLevel(level);
}

// A fixed sequence of numbers from 0 to 1 that look random (a Lehmer generator).
function repeatableRandom(): () => number {
  let seed = 1;
  return () => {
    seed = (seed * 48271) % 2147483647;
    return seed / 2147483647;
  };
}

function sweepLevel(level: Vertex[], side: "left" | "right"): void {
  for (const v of level) {
    v.wanted = v[side].length ? average(v[side].map((p) => portPlace(p.other, p.far))) : v.order;
  }
  level.sort((a, b) => a.wanted - b.wanted || a.order - b.order);
  numberLevel(level);
  swapCrossedNeighbours(level);
}

/**
 * Reorders each level to reduce crossings. Sweeps settle on a nearby order, not
 * the best one, so they run from several starting orders and the best one wins.
 */
function orderLevels(levels: Vertex[][]): void {
  const random = repeatableRandom();
  let best: Vertex[][] = [];
  let fewest = Number.POSITIVE_INFINITY;
  const keepIfBest = (): void => {
    let crossings = 0;
    for (const level of levels) {
      crossings += crossingsLeftOf(level);
      if (crossings >= fewest) return;
    }
    fewest = crossings;
    best = levels.map((l) => [...l]);
  };
  for (let start = 0; start < ORDER_STARTS && fewest > 0; start++) {
    for (const level of levels) {
      if (start > 0) {
        for (const v of level) v.wanted = random();
        level.sort((a, b) => a.wanted - b.wanted);
      }
      numberLevel(level);
    }
    keepIfBest();
    for (let sweep = 0; sweep < ORDER_SWEEPS && fewest > 0; sweep++) {
      if (sweep % 2 === 0) for (const level of levels) sweepLevel(level, "left");
      else for (const level of [...levels].reverse()) sweepLevel(level, "right");
      keepIfBest();
    }
  }
  best.forEach((order, i) => {
    levels[i] = order;
    numberLevel(order);
  });
}

const gapBetween = (a: Vertex, b: Vertex): number => (a.box === null && b.box === null ? SLOT_GAP : BOX_GAP);

/**
 * Moves a level's vertices as close to `wanted` as their order and gaps allow:
 * the exact least-squares answer, by pooling neighbours that would overlap.
 */
function settleLevel(level: readonly Vertex[], wanted: readonly number[], weights: readonly number[]): void {
  const offsets: number[] = [];
  level.forEach((v, i) => {
    const above = level[i - 1];
    offsets.push(above === undefined ? 0 : offsets[i - 1] + above.height + gapBetween(above, v));
  });
  const pools: { at: number; weight: number; count: number }[] = [];
  level.forEach((_, i) => {
    let pool = { at: wanted[i] - offsets[i], weight: weights[i], count: 1 };
    for (let last = pools.at(-1); last && last.at > pool.at; last = pools.at(-1)) {
      const weight = last.weight + pool.weight;
      pool = {
        at: (last.at * last.weight + pool.at * pool.weight) / weight,
        weight,
        count: last.count + pool.count,
      };
      pools.pop();
    }
    pools.push(pool);
  });
  let i = 0;
  for (const pool of pools) {
    for (let n = 0; n < pool.count; n++, i++) level[i].y = pool.at + offsets[i];
  }
}

function alignLevels(levels: readonly Vertex[][]): void {
  for (const level of levels) {
    settleLevel(
      level,
      level.map(() => 0),
      level.map(() => 1),
    );
  }
  for (let sweep = 0; sweep < ALIGN_SWEEPS; sweep++) {
    const leftToRight = sweep % 2 === 0;
    // The last sweeps weigh both sides, so no box ends up pulled to one only.
    const bothSides = sweep >= ALIGN_SWEEPS - 4;
    for (const level of leftToRight ? levels : [...levels].reverse()) {
      const pulls = level.map((v) => {
        const ports = bothSides ? [...v.left, ...v.right] : leftToRight ? v.left : v.right;
        return ports.map((p) => p.other.y + p.far - p.near);
      });
      settleLevel(
        level,
        level.map((v, i) => (pulls[i].length ? average(pulls[i]) : v.y)),
        // A slot counts for more, which keeps long links straight.
        level.map((v, i) => (v.box === null ? 4 : 1) * Math.max(pulls[i].length, 0.1)),
      );
    }
  }
}

interface PlacedGroup {
  width: number;
  height: number;
  boxes: Map<number, PlacedDiagramBox>;
  routes: Map<number, DiagramPoint[]>;
}

function layOutGroup(
  members: readonly number[],
  sizes: readonly DiagramBoxSize[],
  links: readonly DiagramLink[],
  linkIndexes: readonly number[],
): PlacedGroup {
  const between = linkIndexes.filter((i) => links[i].from !== links[i].to);
  const order = referencedFirst(
    members,
    between.map((i) => links[i]),
  );
  const place = new Map(order.map((m, i) => [m, i]));
  const isForwards = ({ from, to }: DiagramLink): boolean => (place.get(from) as number) < (place.get(to) as number);
  // Left to right: the referenced table first, or last for a link that closes a cycle.
  const pairs = between.map((i): [low: number, high: number] => {
    const link = links[i];
    return isForwards(link) ? [link.from, link.to] : [link.to, link.from];
  });
  const levelOf = assignLevels(order, pairs);
  const levels: Vertex[][] = Array.from({ length: Math.max(...levelOf.values()) + 1 }, () => []);
  const addVertex = (level: number, box: number | null, height: number): Vertex => {
    const v: Vertex = { box, level, order: 0, wanted: 0, height, y: 0, left: [], right: [] };
    levels[level].push(v);
    return v;
  };
  const vertexOf = new Map(members.map((m) => [m, addVertex(levelOf.get(m) ?? 0, m, sizes[m].height)]));
  const vertex = (m: number): Vertex => vertexOf.get(m) as Vertex;

  // Each link's way from left to right: its low box, a slot in every level it passes, its high box.
  const paths = pairs.map(([low, high], i) => {
    const link = links[between[i]];
    const [lowY, highY] = isForwards(link) ? [link.fromY, link.toY] : [link.toY, link.fromY];
    const path = [{ v: vertex(low), offset: lowY }];
    for (let l = vertex(low).level + 1; l < vertex(high).level; l++) path.push({ v: addVertex(l, null, 0), offset: 0 });
    path.push({ v: vertex(high), offset: highY });
    path.slice(1).forEach((b, n) => {
      const a = path[n];
      a.v.right.push({ near: a.offset, other: b.v, far: b.offset });
      b.v.left.push({ near: b.offset, other: a.v, far: a.offset });
    });
    return path;
  });

  orderLevels(levels);
  alignLevels(levels);

  const top = Math.min(...levels.map((l) => l[0].y));
  const columns: { x: number; width: number }[] = [];
  let x = 0;
  for (const level of levels) {
    const pieces = level.reduce((sum, v) => sum + v.left.length, 0);
    if (columns.length) x += Math.min(LEVEL_GAP_MIN + 3 * pieces, LEVEL_GAP_MAX);
    const width = Math.max(...level.map((v) => (v.box === null ? 0 : sizes[v.box].width)));
    columns.push({ x, width });
    x += width;
  }

  const boxes = new Map(
    members.map((m) => [m, { ...columns[vertex(m).level], y: vertex(m).y - top, height: sizes[m].height }]),
  );
  const routes = new Map<number, DiagramPoint[]>();
  const ends = (v: Vertex, offset: number): [left: DiagramPoint, right: DiagramPoint] => {
    const c = columns[v.level];
    const y = v.y - top + offset;
    return [
      { x: c.x, y },
      { x: c.x + c.width, y },
    ];
  };
  between.forEach((linkIndex, i) => {
    const route = paths[i].flatMap((p) => ends(p.v, p.offset)).slice(1, -1);
    routes.set(linkIndex, isForwards(links[linkIndex]) ? route : route.reverse());
  });
  for (const i of linkIndexes) {
    const { from, to, fromY, toY } = links[i];
    if (from === to) routes.set(i, [ends(vertex(from), fromY)[1], ends(vertex(to), toY)[1]]);
  }
  const bottom = Math.max(...levels.flat().map((v) => v.y + v.height));
  return { width: x, height: bottom - top, boxes, routes };
}

/** Places every box and routes every link. The same input always gives the same layout. */
export function layOutDiagram(sizes: readonly DiagramBoxSize[], links: readonly DiagramLink[]): DiagramLayout {
  const memberGroups = connectedGroups(sizes.length, links);
  const groupOf = new Map(memberGroups.flatMap((members, g) => members.map((m) => [m, g] as const)));
  const linksOf: number[][] = memberGroups.map(() => []);
  links.forEach((l, i) => {
    linksOf[groupOf.get(l.from) as number].push(i);
  });
  const groups = memberGroups.map((members, g) => layOutGroup(members, sizes, links, linksOf[g]));
  const area = groups.reduce((sum, g) => sum + (g.width + GROUP_GAP) * (g.height + GROUP_GAP), 0);
  const rowWidth = Math.max(Math.sqrt(area * ASPECT), ...groups.map((g) => g.width));

  // Groups fill rows from the tallest down.
  const boxes = new Array<PlacedDiagramBox>(sizes.length);
  const routes = new Array<DiagramPoint[]>(links.length);
  let [x, y, rowHeight, width] = [0, 0, 0, 0];
  for (const g of groups.sort((a, b) => b.height - a.height || b.boxes.size - a.boxes.size)) {
    if (x > 0 && x + g.width > rowWidth) {
      y += rowHeight + GROUP_GAP;
      [x, rowHeight] = [0, 0];
    }
    const [dx, dy] = [MARGIN + x, MARGIN + y];
    for (const [i, b] of g.boxes) boxes[i] = { ...b, x: b.x + dx, y: b.y + dy };
    for (const [i, r] of g.routes) routes[i] = r.map((p) => ({ x: p.x + dx, y: p.y + dy }));
    x += g.width + GROUP_GAP;
    rowHeight = Math.max(rowHeight, g.height);
    width = Math.max(width, x - GROUP_GAP);
  }
  return { width: width + 2 * MARGIN, height: y + rowHeight + 2 * MARGIN, boxes, routes };
}
