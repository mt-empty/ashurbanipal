import type { ForeignKeyEntry } from "../core/types.js";
import type { DiagramTableName } from "./diagram-graph.js";

// ==== Schema diagram: how far around one table it reaches ====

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
