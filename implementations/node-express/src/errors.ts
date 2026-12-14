/**
 * Whether `err` is the engine stopping a slow statement (spec/protocol.md
 * §6): Postgres SQLSTATE 57014, MySQL 3024, MariaDB 1969, or the SQLite
 * interrupt the bounded() timer fires. Answered as 500 `query_timeout`.
 */
export function isQueryTimeout(err: unknown): boolean {
  if (typeof err !== "object" || err === null) return false;
  const { code, errno } = err as { code?: unknown; errno?: unknown };
  return (
    code === "57014" ||
    errno === 3024 ||
    errno === 1969 ||
    code === "SQLITE_INTERRUPT" ||
    // mysql2's client-side per-query timeout (the MySQL version probe).
    code === "PROTOCOL_SEQUENCE_TIMEOUT"
  );
}

/** Guards a timeout interpolated into SQL syntax that cannot use bound parameters. */
export function assertSafeTimeoutMs(timeoutMs: number): void {
  if (!Number.isInteger(timeoutMs) || timeoutMs < 0 || timeoutMs > 3_600_000) {
    throw new Error(`invalid timeoutMs: ${timeoutMs}`);
  }
}

/**
 * Which allow-list (or privilege check) rejected the request — maps 1:1
 * onto spec/protocol.md §2's `unknown_source`/`unknown_schema`/
 * `unknown_table`/`unknown_column`/`not_readable` error codes.
 */
export type NotAllowedKind = "source" | "schema" | "table" | "column" | "not_readable";

export const NOT_ALLOWED_CODE: Record<NotAllowedKind, string> = {
  source: "unknown_source",
  schema: "unknown_schema",
  table: "unknown_table",
  column: "unknown_column",
  not_readable: "not_readable",
};

/** A table/column/sort name did not match the live schema allow-list (spec/protocol.md §6). Maps to 400. */
export class NotAllowedError extends Error {
  readonly kind: NotAllowedKind;

  constructor(what: string, kind: NotAllowedKind) {
    super(`not allowed: ${what}`);
    this.name = "NotAllowedError";
    this.kind = kind;
  }
}

/** A structural violation of the filter AST (spec/protocol.md §5.4.2). Maps to 400. */
export class FilterError extends Error {
  constructor(reason: string) {
    super(`invalid filter: ${reason}`);
    this.name = "FilterError";
  }
}

/** A sort on a column whose type has no ordering (spec/protocol.md §5.4). Maps to 400 unsortable_column. */
export class UnsortableError extends Error {
  constructor(column: string) {
    super(`cannot sort by ${column}: its type has no ordering`);
    this.name = "UnsortableError";
  }
}

/** A value-counts column whose type has no equality (spec/protocol.md §5.13). Maps to ungroupable_column. */
export class UngroupableError extends Error {
  constructor(column: string) {
    super(`cannot group by ${column}: its type has no equality`);
    this.name = "UngroupableError";
  }
}

/**
 * The allow-list already rejects tables the role can't SELECT, so a
 * `permission denied` (SQLSTATE 42501) reaching the row fetch is a
 * residual edge; report it as NotAllowedError (→ 400) rather than letting
 * the raw driver error surface as a 500, as with SQLSTATE 55000
 * (docs/adapter-decisions.md §5.2/§5.3). Also maps a filter value
 * Postgres rejects (a bad-value SQLSTATE, only when values were bound: a NUL
 * byte, or a value a typed comparison's cast refuses) to FilterError, also
 * 400, never a raw 500 (docs/adapter-decisions.md §5.4.2 has the
 * cross-backend rationale). When the request sorts, an "undefined function"
 * error (SQLSTATE 42883) is the sort column's type having no ordering operator
 * (json, xml, geometric types).
 */
export function mapSelectDenied(err: unknown, table: string, sort: string | undefined, filtered: boolean): unknown {
  const code = typeof err === "object" && err !== null && "code" in err ? (err as { code?: unknown }).code : undefined;
  if (code === "42883" && sort !== undefined) return new UnsortableError(sort);
  if (code === "42501" || code === "55000") {
    return new NotAllowedError(`table "${table}"`, "not_readable");
  }
  if (filtered && typeof code === "string" && isBadValueSqlState(code)) {
    const message = err instanceof Error ? err.message : String(err);
    return new FilterError(`value invalid for this backend: ${message}`);
  }
  return err;
}

// 54000 is a Postgres array value with more than 6 dimensions.
const BAD_VALUE_SQLSTATES = new Set([
  "22000",
  "22P02",
  "22003",
  "22007",
  "22008",
  "22015",
  "22021",
  "22023",
  "22025",
  "22P05",
  "54000",
]);

/** Whether an engine's SQLSTATE names a bad value, which in a filtered query is the filter's (spec/protocol.md §5.4.2). */
function isBadValueSqlState(code: string): boolean {
  return BAD_VALUE_SQLSTATES.has(code);
}

/**
 * MySQL/MariaDB analog of {@link mapSelectDenied}: information_schema.tables
 * lists a table the role holds *any* privilege on, not just SELECT, and
 * there is no has_table_privilege function to gate the listing on (see
 * docs/adapter-decisions.md §5.2/§5.3). A residual
 * ER_TABLEACCESS_DENIED_ERROR (errno 1142, both engines) at the row fetch
 * becomes NotAllowedError (→ 400) instead of a raw 500, and so does a view
 * that no longer resolves (1356) or whose definer is gone (1449, reported as
 * 1045 to a role without SET_USER_ID). A bad value in a filtered query (a cast
 * out of range) becomes a FilterError.
 */
export function mapSelectDeniedMysql(err: unknown, table: string, filtered: boolean): unknown {
  if (typeof err !== "object" || err === null) return err;
  const { errno, sqlState } = err as { errno?: unknown; sqlState?: unknown };
  if (errno === 1045 || errno === 1142 || errno === 1356 || errno === 1449) {
    return new NotAllowedError(`table "${table}"`, "not_readable");
  }
  if (filtered && typeof sqlState === "string" && isBadValueSqlState(sqlState)) {
    const message = err instanceof Error ? err.message : String(err);
    return new FilterError(`value invalid for this backend: ${message}`);
  }
  return err;
}
