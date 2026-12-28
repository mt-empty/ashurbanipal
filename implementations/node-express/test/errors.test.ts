import { describe, expect, it, vi } from "vitest";
import { assertSafeTimeoutMs, ConnectionError, QueryFailedError, queryError } from "../src/errors.js";
import { errorResult } from "../src/handlers.js";

/** Errors as each driver gives those the database reports. */
const reported = {
  postgres: (code: string, message: string) => Object.assign(new Error(message), { severity: "ERROR", code }),
  mysql: (errno: number, message: string) =>
    Object.assign(new Error(message), { errno, sqlState: "HY000", sqlMessage: message }),
  sqlite: (code: string, message: string) => Object.assign(new Error(`${code}: ${message}`), { code, errno: 1 }),
};

describe("errorResult", () => {
  const problem = (err: unknown) => {
    const log = vi.spyOn(console, "error").mockImplementation(() => {});
    const { status, body } = errorResult(err);
    const logged = log.mock.calls;
    log.mockRestore();
    return { ...(JSON.parse(body) as { code: string; title: string }), status, logged };
  };

  it("logs the detail of a failure the database did not report, and keeps it out of the title", () => {
    for (const err of [
      new Error("no route to db.internal"),
      Object.assign(new Error("connect ECONNREFUSED 10.0.0.5:5432"), { code: "ECONNREFUSED", errno: -111 }),
      new ConnectionError(reported.postgres("28P01", 'password authentication failed for user "app"')),
      reported.sqlite("SQLITE_MISUSE", "Database handle is closed"),
    ]) {
      expect(problem(err)).toMatchObject({
        status: 500,
        code: "database_error",
        title: "database error",
        logged: [["ashurbanipal: database error", err]],
      });
    }
  });

  it("titles any other database error with the database's own message", () => {
    for (const err of [
      reported.postgres("25006", "cannot execute INSERT in a read-only transaction"),
      reported.mysql(1053, "Server shutdown in progress"),
      reported.sqlite("SQLITE_CORRUPT", "database disk image is malformed"),
    ]) {
      const { status, code, title } = problem(err);
      expect([status, code]).toEqual([500, "database_error"]);
      expect(err.message.endsWith(title), title).toBe(true);
      expect(title).not.toContain("SQLITE_");
    }
  });

  it("names a refused comparison query_failed", () => {
    const refused = queryError(reported.postgres("42883", "operator does not exist: json = json"), true);
    expect(problem(refused)).toMatchObject({
      status: 400,
      code: "query_failed",
      title: "operator does not exist: json = json",
      logged: [],
    });
  });
});

describe("queryError", () => {
  // Shutdowns, a full disk, locks, deadlocks and damaged files are no request's fault.
  const trouble = [
    ...["57P01", "53200", "40001", "08006", "55P03", "XX002"].map((code) => reported.postgres(code, "m")),
    ...[3, 1026, 1053, 1205].map((errno) => reported.mysql(errno, "m")),
    ...["SQLITE_BUSY", "SQLITE_IOERR"].map((code) => reported.sqlite(code, "m")),
  ];
  const timeouts = [
    reported.postgres("57014", "m"),
    reported.mysql(3024, "m"),
    reported.mysql(1969, "m"),
    reported.sqlite("SQLITE_INTERRUPT", "m"),
  ];
  // No operator, a bad value, an extension's own error, clashing collations, text that is not JSON.
  const refusals = [
    ...["42883", "22P02", "54000", "XX000"].map((code) => reported.postgres(code, "m")),
    ...[1267, 1301, 1525, 3141].map((errno) => reported.mysql(errno, "m")),
    reported.sqlite("SQLITE_ERROR", "m"),
  ];

  it("blames a request with a comparison only for what the database refused", () => {
    for (const err of refusals) {
      const failed = queryError(err, true);
      expect(failed).toBeInstanceOf(QueryFailedError);
      expect((failed as Error).message).toBe("m");
      expect(queryError(err, false)).toBe(err);
    }
    for (const err of [...trouble, ...timeouts, new Error("socket hang up")]) expect(queryError(err, true)).toBe(err);
  });
});

// Guards the query-hint splice point (mysql.ts's timedSelect) that can't use a
// bound parameter — same allow-list-before-splice discipline as quoteIdent,
// applied to an integer.
describe("assertSafeTimeoutMs", () => {
  it("accepts a normal config-derived value", () => {
    expect(() => assertSafeTimeoutMs(5000)).not.toThrow();
    expect(() => assertSafeTimeoutMs(0)).not.toThrow();
  });

  it("rejects non-integer, negative, and oversized values", () => {
    expect(() => assertSafeTimeoutMs(1.5)).toThrow("invalid timeoutMs");
    expect(() => assertSafeTimeoutMs(-1)).toThrow("invalid timeoutMs");
    expect(() => assertSafeTimeoutMs(3_600_001)).toThrow("invalid timeoutMs");
    expect(() => assertSafeTimeoutMs(Number.NaN)).toThrow("invalid timeoutMs");
  });
});
