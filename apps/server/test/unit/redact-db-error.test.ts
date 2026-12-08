import { describe, expect, it } from "vitest";
import { DrizzleQueryError } from "drizzle-orm/errors";
import { errorLogFields, isDbError, redactDbError } from "../../src/lib/redact-db-error.js";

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

describe("redactDbError", () => {
  it("logs code and constraint only", () => {
    const lines: object[] = [];
    const out = redactDbError({ error: obj => void lines.push(obj) }, new DrizzleQueryError("q", [SECRET], pgError("23503", "fk")), "ctx");
    expect(lines).toEqual([{ code: "23503", constraint: "fk", context: "ctx" }]);
    expect(out.message).not.toContain(SECRET);
  });
});
