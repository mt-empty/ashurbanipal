import assert from "node:assert/strict";
import { test } from "node:test";
import {
  type DiagramBoxSize,
  type DiagramLink,
  type DiagramPoint,
  layOutDiagram,
  type PlacedDiagramBox,
} from "../src/lib/diagram-layout.ts";
import { fc } from "./support/property.ts";

const graph = fc.integer({ min: 1, max: 14 }).chain((n) =>
  fc.record({
    sizes: fc.array(
      fc.record({ width: fc.integer({ min: 40, max: 200 }), height: fc.integer({ min: 20, max: 160 }) }),
      {
        minLength: n,
        maxLength: n,
      },
    ),
    // Any pair, so cycles, links to the same box and repeated links all occur.
    ends: fc.array(
      fc.record({ from: fc.nat(n - 1), to: fc.nat(n - 1), at: fc.double({ min: 0, max: 1, noNaN: true }) }),
      {
        maxLength: 30,
      },
    ),
  }),
);

type Graph = typeof graph extends fc.Arbitrary<infer T> ? T : never;

const linksOf = (g: Graph): DiagramLink[] =>
  g.ends.map(({ from, to, at }) => ({ from, to, fromY: at * g.sizes[from].height, toY: at * g.sizes[to].height }));

const near = (a: number, b: number): boolean => Math.abs(a - b) < 1e-6;
const EPS = 1e-6;

// Whether the rectangle spanning two points reaches inside a box. A curve stays within that rectangle.
const reachesInto = (a: DiagramPoint, b: DiagramPoint, box: PlacedDiagramBox): boolean =>
  Math.max(a.x, b.x) > box.x + EPS &&
  Math.min(a.x, b.x) < box.x + box.width - EPS &&
  Math.max(a.y, b.y) > box.y + EPS &&
  Math.min(a.y, b.y) < box.y + box.height - EPS;

test("property: boxes never overlap, and all lie inside the diagram", async () => {
  await fc.assert(
    fc.property(graph, (g) => {
      const { boxes, width, height } = layOutDiagram(g.sizes, linksOf(g));
      boxes.forEach((b, i) => {
        assert.ok(b.x >= 0 && b.y >= -EPS && b.x + b.width <= width + EPS && b.y + b.height <= height + EPS);
        assert.ok(b.width >= g.sizes[i].width && b.height === g.sizes[i].height);
        const corner = { x: b.x + b.width, y: b.y + b.height };
        for (const other of boxes.slice(i + 1)) assert.ok(!reachesInto(b, corner, other));
      });
    }),
  );
});

test("property: every link joins its own two rows and passes behind no box", async () => {
  await fc.assert(
    fc.property(graph, (g) => {
      const links = linksOf(g);
      const { boxes, routes } = layOutDiagram(g.sizes, links);
      assert.equal(routes.length, links.length);
      links.forEach((l, i) => {
        const route = routes[i];
        const meets = (p: DiagramPoint, box: PlacedDiagramBox, offset: number): boolean =>
          near(p.y, box.y + offset) && (near(p.x, box.x) || near(p.x, box.x + box.width));
        assert.ok(meets(route[0], boxes[l.from], l.fromY), "start");
        assert.ok(meets(route[route.length - 1], boxes[l.to], l.toY), "end");
        if (l.from === l.to) return;
        assert.equal(route.length % 2, 0);
        for (let p = 1; p < route.length; p++) {
          for (const b of boxes) assert.ok(!reachesInto(route[p - 1], route[p], b), `piece ${p} of link ${i}`);
        }
      });
    }),
  );
});

test("property: without a cycle, a table sits to the right of every table it references", async () => {
  await fc.assert(
    fc.property(graph, (g) => {
      const links = linksOf(g).filter((l) => l.from > l.to);
      const { boxes } = layOutDiagram(g.sizes, links);
      for (const l of links) assert.ok(boxes[l.from].x > boxes[l.to].x);
    }),
  );
});

test("property: the same schema always gives the same layout", async () => {
  await fc.assert(
    fc.property(graph, (g) => {
      assert.deepEqual(layOutDiagram(g.sizes, linksOf(g)), layOutDiagram(g.sizes, linksOf(g)));
    }),
  );
});

test("a chain with one crossing order is untangled", () => {
  const sizes: DiagramBoxSize[] = Array.from({ length: 6 }, () => ({ width: 100, height: 30 }));
  // 3, 4, 5 each reference one of 0, 1, 2, in reverse; 5 ties the groups together.
  const links = [
    [3, 2],
    [4, 1],
    [5, 0],
    [4, 0],
    [4, 2],
  ].map(([from, to]) => ({ from, to, fromY: 15, toY: 15 }));
  const { boxes } = layOutDiagram(sizes, links);
  const side = (a: number, b: number): number => Math.sign(boxes[a].y - boxes[b].y);
  assert.equal(side(3, 5), side(2, 0));
  assert.equal(side(2, 1), side(1, 0));
});
