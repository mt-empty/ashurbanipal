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
 * Which allow-list rejected the request — maps 1:1 onto spec/protocol.md §2's
 * `unknown_source`/`unknown_schema`/`unknown_table`/`unknown_column` codes.
 */
export type NotAllowedKind = "source" | "schema" | "table" | "column";

export const NOT_ALLOWED_CODE: Record<NotAllowedKind, string> = {
  source: "unknown_source",
  schema: "unknown_schema",
  table: "unknown_table",
  column: "unknown_column",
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

/**
 * The database's own message for a listed table it won't read (spec/protocol.md
 * §2): the role lacks the right, or the view can't run now. Maps to 400
 * not_readable.
 */
export class NotReadableError extends Error {
  constructor(message: string, cause?: unknown) {
    super(message, { cause });
    this.name = "NotReadableError";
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

/** A filter or a join the database refused (spec/protocol.md §2); `message` is the database's own. Maps to 400 query_failed. */
export class QueryFailedError extends Error {
  constructor(message: string, cause: unknown) {
    super(message, { cause });
    this.name = "QueryFailedError";
  }
}

/** No connection to the database. `cause` can name the host and user, so it is only logged. */
export class ConnectionError extends Error {
  constructor(cause: unknown) {
    super("no connection to the database", { cause });
    this.name = "ConnectionError";
  }
}

// By SQLSTATE class: connection, transaction rollback, resources, operator
// intervention (a shutdown) and system errors; and a lock not available, or
// damaged data or a damaged index.
const PG_TROUBLE = /^(08|40|53|57|58|55P03|XX001|XX002)/;

// A file, memory or storage error, a shutdown, a full temporary table, a lock
// timeout, a deadlock, or a killed query. Every code under 1000 is trouble too.
const MYSQL_TROUBLE = new Set([1021, 1024, 1026, 1030, 1034, 1037, 1038, 1041, 1053, 1114, 1205, 1213, 1317]);

const SQLITE_TROUBLE = new Set([
  "SQLITE_BUSY",
  "SQLITE_LOCKED",
  "SQLITE_NOMEM",
  "SQLITE_IOERR",
  "SQLITE_CORRUPT",
  "SQLITE_FULL",
  "SQLITE_NOTADB",
]);

/**
 * An error the database itself reported, as each driver gives it: its message,
 * and whether it is `trouble` on the server's side, which no request causes.
 * Undefined for any other error, whose text can name the host.
 */
function reportedError(err: unknown): { message: string; trouble: boolean } | undefined {
  if (!(err instanceof Error)) return undefined;
  const { message, code, errno, severity, sqlMessage } = err as Error & Record<string, unknown>;
  if (typeof severity === "string") return { message, trouble: PG_TROUBLE.test(String(code)) };
  if (typeof sqlMessage === "string") {
    return { message: sqlMessage, trouble: Number(errno) < 1000 || MYSQL_TROUBLE.has(Number(errno)) };
  }
  // sqlite3 puts the code before the message, and SQLITE_MISUSE is its own (a closed handle).
  if (typeof code === "string" && code.startsWith("SQLITE_") && code !== "SQLITE_MISUSE") {
    return { message: message.replace(`${code}: `, ""), trouble: SQLITE_TROUBLE.has(code) };
  }
  return undefined;
}

/** The database's own message, for an error it reported itself. */
export function databaseMessage(err: unknown): string | undefined {
  return reportedError(err)?.message;
}

/** A refused read as a {@link NotReadableError}, with the hint Postgres may send. */
export function notReadable(err: unknown): NotReadableError {
  const { hint } = err as { hint?: unknown };
  const message = databaseMessage(err) ?? String(err);
  return new NotReadableError(typeof hint === "string" ? `${message}. ${hint}` : message, err);
}

/**
 * What a failed data query means (spec/protocol.md §2). Where the request
 * `compares` (a filter or a join), whatever the database reports is its answer
 * to that request, unless it is trouble on the server's side.
 */
export function queryError(err: unknown, compares: boolean): unknown {
  const reported = reportedError(err);
  if (!compares || reported === undefined || reported.trouble || isQueryTimeout(err)) return err;
  return new QueryFailedError(reported.message, err);
}
