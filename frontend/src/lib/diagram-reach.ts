import type { ForeignKeyEntry } from "../core/types.js";
import type { DiagramTableName } from "./diagram-graph.js";

// ==== Schema diagram: how far around one table it reaches, and the routes between two ====

/** The stops of the schema diagram's slider: how many foreign keys away from the centre table it shows. */
export const DIAGRAM_REACHES = [1, 2, 3, 4, "all"] as const;

export type DiagramReach = (typeof DIAGRAM_REACHES)[number];

/** A stored diagram reach; anything unknown reads as one step. */
export const parseDiagramReach = (stored: string | null): DiagramReach =>
  DIAGRAM_REACHES.find((reach) => String(reach) === stored) ?? 1;

export const isSameDiagramTable = (a: DiagramTableName, b: DiagramTableName): boolean =>
  a.table === b.table && a.schema === b.schema;

const nameKey = (t: DiagramTableName): string => JSON.stringify([t.schema ?? null, t.table]);

/**
 * The foreign keys between tables at most `steps` keys away from `centre`,
 * followed in either direction. Keys between two of its neighbours are included.
 */
export function foreignKeysAround(
  keys: readonly ForeignKeyEntry[],
  centre: DiagramTableName,
  steps: number,
): ForeignKeyEntry[] {
  const ends = keys.map((k) => [nameKey(k), nameKey(k.references)]);
  let reached = new Set([nameKey(centre)]);
  for (let step = 0; step < steps; step++) {
    const next = new Set(reached);
    for (const [from, to] of ends) {
      if (reached.has(from)) next.add(to);
      if (reached.has(to)) next.add(from);
    }
    reached = next;
  }
  return keys.filter((_, i) => ends[i].every((end) => reached.has(end)));
}

/** How many other tables a table's foreign keys link it to. */
export interface TableLinkCounts {
  references: number;
  referencedBy: number;
  // Linked tables of either kind that are not drawn.
  hidden: number;
  toItself: boolean;
}

/** Counts a table's links over every key, not only the ones the schema diagram draws. */
export function countTableLinks(
  keys: readonly ForeignKeyEntry[],
  table: DiagramTableName,
  drawn: readonly DiagramTableName[],
): TableLinkCounts {
  const name = nameKey(table);
  const references = new Set<string>();
  const referencedBy = new Set<string>();
  for (const k of keys) {
    const [from, to] = [nameKey(k), nameKey(k.references)];
    if (from === name) references.add(to);
    if (to === name) referencedBy.add(from);
  }
  const toItself = references.delete(name);
  referencedBy.delete(name);
  const drawnNames = new Set(drawn.map(nameKey));
  const hidden = [...new Set([...references, ...referencedBy])].filter((other) => !drawnNames.has(other)).length;
  return { references: references.size, referencedBy: referencedBy.size, hidden, toItself };
}

/** The shortest routes between two tables, each `steps` foreign keys long. */
export interface TableRoutes {
  steps: number;
  count: number;
  /** The tables of one route, both ends included. Index 0 to `count - 1`, those through less linked tables first. */
  tablesAt: (index: number) => DiagramTableName[];
}

/** Finds the shortest routes between two tables over foreign keys, followed in either direction. Null when none leads there. */
export function findTableRoutes(
  keys: readonly ForeignKeyEntry[],
  from: DiagramTableName,
  to: DiagramTableName,
): TableRoutes | null {
  const tables = new Map<string, DiagramTableName>();
  const linked = new Map<string, Set<string>>();
  const link = (a: DiagramTableName, b: DiagramTableName): void => {
    const name = nameKey(a);
    tables.set(name, a);
    const others = linked.get(name) ?? new Set();
    linked.set(name, others.add(nameKey(b)));
  };
  for (const k of keys) {
    const holder = { table: k.table, ...(k.schema === undefined ? {} : { schema: k.schema }) };
    link(holder, k.references);
    link(k.references, holder);
  }
  const linksOf = (name: string): Set<string> => linked.get(name) ?? new Set();

  const start = nameKey(from);
  const end = nameKey(to);
  const steps = new Map([[start, 0]]);
  // How many shortest routes lead to a table; counted, not listed, as there can be very many.
  const routes = new Map([[start, 1]]);
  const stepsTo = (name: string): number => steps.get(name) ?? Number.POSITIVE_INFINITY;
  const routesTo = (name: string): number => routes.get(name) ?? 0;
  // A Map's keys include those added while it is walked, so this goes outwards step by step.
  for (const name of steps.keys()) {
    for (const next of linksOf(name)) {
      if (!steps.has(next)) steps.set(next, stepsTo(name) + 1);
      if (stepsTo(next) === stepsTo(name) + 1) routes.set(next, routesTo(next) + routesTo(name));
    }
  }
  if (start === end || !steps.has(end)) return null;

  const tablesAt = (index: number): DiagramTableName[] => {
    const names = [end];
    let left = index;
    while (names[0] !== start) {
      const before = [...linksOf(names[0])]
        .filter((name) => stepsTo(name) === stepsTo(names[0]) - 1)
        .sort((a, b) => linksOf(a).size - linksOf(b).size);
      const via = before.find((name) => {
        if (left < routesTo(name)) return true;
        left -= routesTo(name);
        return false;
      });
      if (via === undefined) throw new RangeError(`No table route at index ${index}`);
      names.unshift(via);
    }
    return names.map((name) => tables.get(name) as DiagramTableName);
  };
  return { steps: stepsTo(end), count: routesTo(end), tablesAt };
}

/** The foreign keys between each table of a route and the next. */
export function foreignKeysAlong(
  keys: readonly ForeignKeyEntry[],
  route: readonly DiagramTableName[],
): ForeignKeyEntry[] {
  const at = new Map(route.map((t, i) => [nameKey(t), i]));
  return keys.filter((k) => {
    const [a, b] = [at.get(nameKey(k)), at.get(nameKey(k.references))];
    return a !== undefined && b !== undefined && Math.abs(a - b) === 1;
  });
}
