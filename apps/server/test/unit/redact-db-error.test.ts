import { describe, expect, it } from "vitest";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { errorLogFields, errorSummaryFields, isDbError, redactDbError } from "../../src/lib/redact-db-error.js";

const SECRET = "note body that must not reach a log";

function pgError(code: string, constraint?: string): Error {
  return Object.assign(new Error(`insert failed: ${SECRET}`), { code, severity: "ERROR", constraint, detail: `Failing row contains (${SECRET})` });
}

describe("errorLogFields", () => {
  it("reduces a DrizzleQueryError to the pg code and constraint, with no message, params or cause", () => {
    const err = new DrizzleQueryError("insert into notes values ($1)", [SECRET], pgError("23505", "notes_slug_key"));
    const fields = errorLogFields(err);
    expect(fields).toEqual({ code: "23505", constraint: "notes_slug_key" });
    expect(JSON.stringify(fields)).not.toContain(SECRET);
  });

  it("keeps the failing cause's class, message and stack when a query failed on a connection problem", () => {
    const timeout = new Error("timeout exceeded when trying to connect");
    const err = new DrizzleQueryError("insert into notes values ($1)", [SECRET], timeout);
    const fields = errorLogFields(err) as { code: unknown; name: unknown; message: unknown; stack: unknown };
    expect(fields).toMatchObject({ code: null, name: "Error", message: "timeout exceeded when trying to connect", stack: timeout.stack });
    expect(JSON.stringify(fields)).not.toContain(SECRET);
  });

  it("finds a database error behind a wrapper and keeps its code two levels down", () => {
    const wrapped = new Error("persist failed", { cause: new DrizzleQueryError("update t set b = $1", [SECRET], pgError("40001")) });
    expect(isDbError(wrapped)).toBe(true);
    const fields = errorLogFields(wrapped);
    expect(fields).toEqual({ code: "40001", constraint: null });
    expect(JSON.stringify(fields)).not.toContain(SECRET);
  });

  it("logs any other error whole, so its stack stays available", () => {
    const err = Object.assign(new Error("write EPIPE"), { code: "EPIPE" });
    expect(isDbError(err)).toBe(false);
    expect(errorLogFields(err)).toEqual({ err });
  });
});

describe("errorSummaryFields", () => {
  it("keeps code, constraint and the top error's name for a DrizzleQueryError, with no message or params", () => {
    const err = new DrizzleQueryError("insert into t values ($1)", [SECRET], pgError("23505", "t_key"));
    const fields = errorSummaryFields(err);
    expect(fields).toEqual({ code: "23505", constraint: "t_key", name: err.name });
    expect(JSON.stringify(fields)).not.toContain(SECRET);
  });

  it("finds a pg error behind a wrapper", () => {
    const wrapped = new Error("persist failed", { cause: new DrizzleQueryError("q", [SECRET], pgError("40001")) });
    expect(errorSummaryFields(wrapped)).toEqual({ code: "40001", constraint: null, name: "Error" });
  });

  it("never logs a non-database error whole: name only, no message or stack", () => {
    const err = new TypeError(`bad ${SECRET}`);
    const fields = errorSummaryFields(err);
    expect(fields).toEqual({ code: null, constraint: null, name: "TypeError" });
    expect(JSON.stringify(fields)).not.toContain(SECRET);
  });

  it("names a thrown non-Error by its typeof", () => {
    expect(errorSummaryFields(SECRET)).toEqual({ code: null, constraint: null, name: "string" });
  });
});

describe("redactDbError", () => {
  it("logs code and constraint only", () => {
    const lines: object[] = [];
    const out = redactDbError({ error: obj => void lines.push(obj) }, new DrizzleQueryError("q", [SECRET], pgError("23503", "fk")), "ctx");
    expect(lines).toEqual([{ code: "23503", constraint: "fk", context: "ctx" }]);
    expect(out.message).not.toContain(SECRET);
  });
});
