import { pgErrorSummary } from "../db/pg-errors.js";

const CHAIN_DEPTH = 5;

function chainOf(err: unknown): unknown[] {
  const links: unknown[] = [];
  let e: unknown = err;
  for (let depth = 0; depth < CHAIN_DEPTH && typeof e === "object" && e !== null; depth++) {
    links.push(e);
    e = (e as { cause?: unknown }).cause;
  }
  return links;
}

type Shape = { query?: unknown; params?: unknown; code?: unknown; severity?: unknown };

// A `DrizzleQueryError` carries the SQL and its params; its message repeats them.
function isDrizzleQueryError(e: unknown): boolean {
  const o = e as Shape;
  return "query" in o && "params" in o;
}

// Not just any 5-character code: Node's `EPIPE` has the same shape. A pg error also carries `severity`.
function isPgError(e: unknown): boolean {
  const o = e as Shape;
  return typeof o.code === "string" && /^[0-9A-Z]{5}$/.test(o.code) && typeof o.severity === "string";
}

/** A `DrizzleQueryError` or a pg error anywhere in the cause chain. */
export function isDbError(err: unknown): boolean {
  return chainOf(err).some(e => isDrizzleQueryError(e) || isPgError(e));
}

interface DbErrorSummary {
  code: string | null;
  constraint: string | null;
  name?: string;
  message?: string;
  stack?: string;
}

function pgSummaryInChain(links: unknown[]): { code: string; constraint: string | null } | null {
  for (const link of links) {
    const { code, constraint } = pgErrorSummary(link);
    if (code !== null) return { code, constraint };
  }
  return null;
}

/**
 * `withDetail` adds the name, message and stack of the deepest cause that is neither a pg error nor a `DrizzleQueryError`, when no pg
 * error is in the chain: that is a connection-level failure (pool timeout, terminated connection), which carries no query params.
 * A pg error's message and `detail` can echo the written values, so they are never logged.
 */
function dbErrorSummary(err: unknown, withDetail: boolean): DbErrorSummary {
  const links = chainOf(err);
  const pg = pgSummaryInChain(links);
  if (pg !== null) return pg;
  const base: DbErrorSummary = { code: null, constraint: null, name: err instanceof Error ? err.name : typeof err };
  if (!withDetail) return base;
  const cause = [...links].reverse().find(e => e instanceof Error && !isDrizzleQueryError(e) && !isPgError(e)) as Error | undefined;
  return cause === undefined ? base : { code: null, constraint: null, name: cause.constructor.name || cause.name, message: cause.message, ...(cause.stack === undefined ? {} : { stack: cause.stack }) };
}

/** For a log call that has no known-error handling of its own: a database error is reduced to its code (or, for a connection failure, the failing cause), anything else is logged whole. */
export function errorLogFields(err: unknown): object {
  return isDbError(err) ? dbErrorSummary(err, true) : { err };
}

/**
 * For log calls whose error may echo user content even when it is not a database error (a throw while extracting from a note): only
 * `{ code, constraint, name }` is logged, never a message or stack, so unlike `errorLogFields` a non-database error is not logged whole.
 */
export function errorSummaryFields(err: unknown): { code: string | null; constraint: string | null; name: string } {
  const pg = pgSummaryInChain(chainOf(err));
  return { code: pg?.code ?? null, constraint: pg?.constraint ?? null, name: err instanceof Error ? err.name : typeof err };
}

/**
 * For unexpected DB errors on ciphertext writes. drizzle-orm 0.44's `DrizzleQueryError` puts the SQL and `params` in `message`, and the
 * global handler hands the whole err to pino, so they would be logged; a pg error's `detail` ("Failing row contains ...") likewise. Callers
 * handle errors they know (`TxAbort`, known constraint names) and `throw redactDbError(...)` for the rest. Only `{ code, constraint, context }`
 * is logged, plus `name` for non-pg errors (no SQLSTATE), never the message. The returned Error has no `cause` (the global handler would log
 * it with the params) and still gives a 500.
 */
export function redactDbError(log: { error(obj: object, msg: string): void }, err: unknown, context: string): Error {
  const summary = dbErrorSummary(err, false);
  log.error({ ...summary, context }, `${context}時發生非預期的資料庫錯誤（錯誤本體已遮蔽）`);
  return new Error(`${context}：資料庫錯誤（code ${summary.code ?? "unknown"}；細節已遮蔽）`);
}
