import type { DiagramTableName } from "./diagram-graph.js";
import type { PlacedDiagramBox } from "./diagram-layout.js";

// ==== Schema diagram: which table a search or an arrow key leads to ====

/**
 * Indexes of the tables whose name contains `query`, ignoring case: whole names
 * first, then names starting with it. A table with a schema answers to both
 * `schema.table` and `table`.
 */
export function findDiagramTables(tables: readonly DiagramTableName[], query: string): number[] {
  const wanted = query.trim().toLowerCase();
  if (wanted === "") return [];
  const rank = (names: readonly string[]): number => {
    if (names.includes(wanted)) return 0;
    return names.some((n) => n.startsWith(wanted)) ? 1 : 2;
  };
  return tables
    .map(({ schema, table }, i) => {
      const names = schema === undefined ? [table] : [`${schema}.${table}`, table];
      return { i, names: names.map((n) => n.toLowerCase()) };
    })
    .filter((t) => t.names[0].includes(wanted))
    .sort((a, b) => rank(a.names) - rank(b.names) || a.i - b.i)
    .map((t) => t.i);
}

const DIRECTIONS: Record<string, [dx: number, dy: number]> = {
  ArrowLeft: [-1, 0],
  ArrowRight: [1, 0],
  ArrowUp: [0, -1],
  ArrowDown: [0, 1],
};

/** The nearest box an arrow key leads to from box `at`, or -1 when none lies that way. */
export function boxTowardsArrow(boxes: readonly PlacedDiagramBox[], at: number, key: string): number {
  const direction = DIRECTIONS[key];
  if (!direction) return -1;
  const [dx, dy] = direction;
  const centre = (b: PlacedDiagramBox) => ({ x: b.x + b.width / 2, y: b.y + b.height / 2 });
  const from = centre(boxes[at]);
  let nearest = -1;
  let least = Number.POSITIVE_INFINITY;
  boxes.forEach((b, i) => {
    const to = centre(b);
    const ahead = (to.x - from.x) * dx + (to.y - from.y) * dy;
    const aside = Math.abs((to.x - from.x) * dy) + Math.abs((to.y - from.y) * dx);
    // Only boxes more ahead than aside for up and down, which keeps those keys in a column.
    if (i === at || ahead <= 0 || (dy !== 0 && aside > ahead)) return;
    const distance = ahead + 2 * aside;
    if (distance < least) [least, nearest] = [distance, i];
  });
  return nearest;
}
