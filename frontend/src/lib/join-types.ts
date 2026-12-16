import type { ClassedColumn, Column, ColumnClass, TableRef } from "../core/types.js";

// ==== Join pair checks (spec/protocol.md §5.11.2) ====
// The server reports each column's column class, so the form greys the pairs
// it would reject by type: a different class, two different enumerated types
// (`enum_type`), two columns with different `collation`s, or a class that
// cannot be joined at all.

const NOT_JOINABLE: ReadonlySet<ColumnClass> = new Set(["float", "json", "array", "other"]);
// A filter's two columns compare in the engine's own types (spec/protocol.md §5.4.2), so float
// pairs are allowed there; these never compare.
const NOT_COMPARABLE: ReadonlySet<ColumnClass> = new Set(["json", "array", "other"]);

const LABEL: Record<ColumnClass, string> = {
  number: "number",
  text: "text",
  uuid: "uuid",
  boolean: "boolean",
  temporal: "date/time",
  time: "time",
  binary: "binary",
  enum: "enum",
  untyped: "untyped",
  float: "float",
  json: "json",
  array: "array",
  other: "other",
};

export interface JoinMismatch {
  // Short, for a menu row: `text ≠ uuid`, `jsonb: not joinable`.
  note: string;
  // A sentence for under the pair.
  message: string;
}

// A full type can be long (MySQL `enum('a','b',…)`), so notes cut it to fit a menu row.
export const truncateType = (type: string): string => (type.length > 24 ? `${type.slice(0, 23)}…` : type);

// Why column `candidate` cannot pair with `other`, or null when it can.
export function joinMismatch(candidate: ClassedColumn, other: ClassedColumn): JoinMismatch | null {
  const candidateReason = unjoinableReason(candidate);
  const blocked = candidateReason ?? unjoinableReason(other);
  if (blocked) {
    const type = truncateType(candidateReason ? candidate.type : other.type);
    return { note: blocked, message: `${type} columns cannot be joined. Pick another column.` };
  }
  const a = candidate.class;
  const b = other.class;
  const left = truncateType(candidate.type);
  const right = truncateType(other.type);
  if (a === b && (a !== "enum" || candidate.enum_type === other.enum_type)) return collationClash(candidate, other);
  return {
    note: `${left} ≠ ${right}`,
    message:
      a === b
        ? `${left} cannot be joined to ${right}: they are different enumerated types.`
        : `${LABEL[a]} cannot be joined to ${LABEL[b]}. Pick columns of the same kind.`,
  };
}

// Two columns that both report a collation, and differ: the engine refuses to compare them,
// MySQL ENUMs included (spec/protocol.md §5.11.2).
function collationClash(candidate: ClassedColumn, other: ClassedColumn): JoinMismatch | null {
  const [x, y] = [candidate.collation, other.collation];
  if (!x || !y || x === y) return null;
  const [left, right] = [truncateType(candidate.type), truncateType(other.type)];
  return {
    note: "different collations",
    message: `${left} and ${right} use different text collations (${x} and ${y}).`,
  };
}

// Why a filter cannot compare column `candidate` with `other` (spec/protocol.md §5.4.2), or
// null when it can: one class, or float with number or float; json, array and other never.
export function compareMismatch(candidate: ClassedColumn, other: ClassedColumn): string | null {
  const [a, b] = [candidate.class, other.class];
  const pair = new Set([a, b]);
  const sameKind = a === b && (a !== "enum" || candidate.enum_type === other.enum_type);
  const numeric = pair.has("float") && [...pair].every((c) => c === "float" || c === "number");
  if (NOT_COMPARABLE.has(a) || NOT_COMPARABLE.has(b) || !(sameKind || numeric))
    return `${truncateType(candidate.type)} ≠ ${truncateType(other.type)}`;
  return collationClash(candidate, other)?.note ?? null;
}

// A column that cannot join anything, whatever the other side is.
export function unjoinableReason(column: ClassedColumn): string | null {
  return NOT_JOINABLE.has(column.class) ? `${truncateType(column.type)}: not joinable` : null;
}

// The note a menu row shows for `column` when the other side is `other` (or
// nothing picked yet); a non-null note means the row is greyed.
export function pairNote(column: ClassedColumn, other: ClassedColumn | undefined): string | null {
  return other === undefined ? unjoinableReason(column) : (joinMismatch(column, other)?.note ?? null);
}

export interface ForeignKeyPair {
  // Index into the `earlier` list.
  at: number;
  leftColumn: string;
  rightColumn: string;
}

// Whether column `c` of table `from` references table `to`. A reference's
// schema is relative to its own table, absent meaning the same one
// (spec/protocol.md §5.4.1).
function refersTo(c: Column, from: TableRef, to: TableRef): boolean {
  const r = c.references;
  return (
    r !== undefined && r.table === to.table && (r.schema ?? from.schema) === to.schema && from.source === to.source
  );
}

// A foreign key between `table` (with columns `own`) and one of the earlier
// tables, in either direction, as an ON pair; the first match wins.
export function findForeignKey(
  earlier: readonly { table: TableRef; columns: readonly Column[] }[],
  table: TableRef,
  own: readonly Column[],
): ForeignKeyPair | null {
  for (const [at, e] of earlier.entries()) {
    const out = e.columns.find((c) => refersTo(c, e.table, table));
    if (out?.references) return { at, leftColumn: out.name, rightColumn: out.references.column };
    const back = own.find((c) => refersTo(c, table, e.table));
    if (back?.references) return { at, leftColumn: back.references.column, rightColumn: back.name };
  }
  return null;
}
