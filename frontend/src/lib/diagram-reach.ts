import type { ForeignKeyEntry } from "../core/types.js";
import type { DiagramTableName } from "./diagram-graph.js";

// ==== Schema diagram: how far around one table it reaches ====

/** How many foreign keys away from the centre table the schema diagram shows, or the whole schema. */
export type DiagramReach = "1" | "2" | "all";

/** A stored diagram reach; anything unknown reads as one step. */
export const parseDiagramReach = (stored: string | null): DiagramReach =>
  stored === "2" || stored === "all" ? stored : "1";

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
