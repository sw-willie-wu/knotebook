import { performance } from "node:perf_hooks";
import { sql, type SQL } from "drizzle-orm";
import type { SearchGroupKind, SearchQuery } from "@knotebook/shared";
import { isQueryCanceled } from "../../db/pg-errors.js";
import type { Tx } from "../../db/tx.js";
import {
  buildCommonWordsProbe, buildDocumentQuery, buildFoundQuery, buildPlacesQuery, canUseIndex, placeWordsOf, readsText,
  type DocumentRow, type FoundFileRow, type FoundNoteRow, type FoundPageKey, type PlaceRow, type SearchScope, type TextPath,
} from "../search-groups-sql.js";
import type { SearchGroupsTuning } from "../search-groups-tuning.js";
import { SEARCH_MATCHES_PER_NOTE } from "../search-sql.js";

/** The reader went away: nothing more is run. */
export class SearchAbandonedError extends Error {
  constructor() {
    super("search: the reader went away");
    this.name = "SearchAbandonedError";
  }
}

class OutOfTimeError extends Error {
  constructor() {
    super("search: out of time");
    this.name = "OutOfTimeError";
  }
}

export type SearchStep = "probe" | "list" | "names" | "document" | "places";
export interface SearchGroupsHooks {
  /** Runs under the statement's own time limit, right before it. */
  beforeStatement?: (tx: Tx, step: SearchStep, kind: SearchGroupKind) => Promise<void>;
}

export interface GroupCursor {
  key: FoundPageKey;
  /** From a list that compares file names only, after the text ran out of time: later pages must stay on that list, which is in another order. */
  namesOnly: boolean;
}

export interface FoundGroup {
  kind: SearchGroupKind;
  rows: Array<FoundNoteRow | FoundFileRow>;
  more: boolean;
  total: number;
  placesOf: ReadonlyMap<string, PlaceRow[]>;
  timedOut: boolean;
  namesOnly: boolean;
}

export interface SearchGroupInput {
  kind: SearchGroupKind;
  scope: SearchScope;
  query: SearchQuery;
  limit: number;
  /** Whether the site reads text out of files. */
  fileText: boolean;
  cursor: GroupCursor | null;
  tuning: SearchGroupsTuning;
  /** On the clock of `performance.now()`: when the whole request has to be done. */
  requestEnd: number;
  /** Of the time until `requestEnd`, what is kept for looking at file names alone. */
  reservedMs: number;
  statement: RunningStatement;
  signal?: AbortSignal;
  hooks?: SearchGroupsHooks;
}

/** The statement a transaction is waiting for, so that another connection can cancel it. */
export interface RunningStatement {
  pid: number | null;
  running: boolean;
  cancelling: Promise<unknown> | null;
}

export async function cancelStatementInTx(tx: Tx, statement: RunningStatement): Promise<void> {
  // Checked only now that there is a connection to cancel from: by then it may have ended, and the next one on that connection is someone else's.
  if (!statement.running || statement.pid === null) return;
  statement.cancelling = tx.execute(sql`select pg_cancel_backend(${statement.pid}::int)`);
  await statement.cancelling;
}

const isOutOfTime = (err: unknown): boolean => err instanceof OutOfTimeError || isQueryCanceled(err);

async function setUpInTx(tx: Tx, tuning: SearchGroupsTuning, statement: RunningStatement): Promise<void> {
  await tx.setTransaction({ isolationLevel: "repeatable read", accessMode: "read only" });
  // Estimated costs are far above what these take, so compiling them would take most of the time.
  await tx.execute(sql`set local jit = off`);
  const { rows } = await tx.execute<{ pid: number }>(sql`select set_config('work_mem', ${tuning.workMem}, true), pg_backend_pid() as pid`);
  statement.pid = rows[0]!.pid;
}

type Run = <T extends Record<string, unknown>>(step: SearchStep, statement: SQL, maxMs?: number) => Promise<T[]>;

/** Statements that together have to be done by `deadline`. */
function runnerFor(tx: Tx, kind: SearchGroupKind, deadline: number, input: Pick<SearchGroupInput, "tuning" | "signal" | "hooks" | "statement">): Run {
  const { statement: current } = input;
  return async <T extends Record<string, unknown>>(step: SearchStep, statement: SQL, maxMs = Infinity): Promise<T[]> => {
    if (input.signal?.aborted) throw new SearchAbandonedError();
    const left = Math.floor(Math.min(deadline - performance.now(), maxMs));
    if (left < input.tuning.minStatementMs) throw new OutOfTimeError();
    await tx.execute(sql`select set_config('statement_timeout', ${String(left)}, true)`);
    if (input.signal?.aborted) throw new SearchAbandonedError();
    current.running = true;
    try {
      await input.hooks?.beforeStatement?.(tx, step, kind);
      return (await tx.execute(statement)).rows as T[];
    } finally {
      current.running = false;
      // The connection must not go back to the pool with a cancellation still on its way to it.
      await current.cancelling?.catch(() => {});
    }
  };
}

/** Runs `body` so that running out of time undoes only what it did: `null` then, and the transaction goes on. */
async function withinTime<T>(tx: Tx, signal: AbortSignal | undefined, body: (sp: Tx) => Promise<T>): Promise<T | null> {
  try {
    return await tx.transaction(body);
  } catch (err) {
    // A cancelled statement fails just like one that ran out of time.
    if (signal?.aborted) throw new SearchAbandonedError();
    if (isOutOfTime(err)) return null;
    throw err;
  }
}

async function pathFor(tx: Tx, deadline: number, input: SearchGroupInput): Promise<TextPath> {
  const { kind } = input;
  if (!canUseIndex(input.query)) return "scan";
  if (kind === "note") return "index";
  const probe = buildCommonWordsProbe(tx, { kind, scope: input.scope, query: input.query, scanShare: input.tuning.scanShare, sampleBlocks: input.tuning.sampleBlocks });
  const rows = await withinTime(tx, input.signal, sp => runnerFor(sp, kind, deadline, input)<{ common: boolean }>("probe", probe, input.tuning.probeMs));
  return rows?.[0]!.common === true ? "scan" : "index";
}

async function findGroup(tx: Tx, deadline: number, text: boolean, input: SearchGroupInput): Promise<FoundGroup> {
  const { kind, scope, query, limit } = input;
  const run = runnerFor(tx, kind, deadline, input);
  const readText = text && readsText(query);
  const path = readText ? await pathFor(tx, deadline, input) : "scan";
  const found = await run<FoundNoteRow | FoundFileRow>(text ? "list" : "names", buildFoundQuery(tx, { kind, scope, query, text, path, after: input.cursor?.key ?? null, limit }));
  const rows = found.slice(0, limit);
  const words = placeWordsOf(query);
  const docs = rows.filter(r => r.places > 0).map(r => ({ id: r.id, noteId: kind === "attachment" ? (r as FoundFileRow).note_id : null }));
  const placesOf = new Map<string, PlaceRow[]>();
  if (docs.length > 0) {
    for (const p of await run<PlaceRow>("places", buildPlacesQuery({ kind, docs, words, afterOrd: null, limit: SEARCH_MATCHES_PER_NOTE }))) {
      const list = placesOf.get(p.id);
      if (list) list.push(p);
      else placesOf.set(p.id, [p]);
    }
  }
  return { kind, rows, more: found.length > limit, total: rows[0]?.total ?? 0, placesOf, timedOut: false, namesOnly: false };
}

export async function runSearchGroupInTx(tx: Tx, input: SearchGroupInput): Promise<FoundGroup> {
  const { kind, tuning, cursor, requestEnd, signal } = input;
  const groupEnd = performance.now() + tuning.groupMs;
  await setUpInTx(tx, tuning, input.statement);
  if (kind === "note") return (await withinTime(tx, signal, sp => findGroup(sp, Math.min(groupEnd, requestEnd), true, input))) ?? unfinishedGroup(kind);
  const readsFiles = input.fileText && readsText(input.query);
  if (readsFiles && cursor?.namesOnly !== true) {
    const group = await withinTime(tx, signal, sp => findGroup(sp, Math.min(groupEnd, requestEnd - (cursor === null ? input.reservedMs : 0)), true, input));
    if (group !== null || cursor !== null) return group ?? unfinishedGroup(kind);
  }
  const byName = await withinTime(tx, signal, sp => findGroup(sp, Math.min(performance.now() + tuning.fileNamesMs, requestEnd), false, input));
  return byName === null ? unfinishedGroup(kind) : { ...byName, timedOut: readsFiles, namesOnly: readsFiles };
}

/** Nothing found in the time there was. */
export const unfinishedGroup = (kind: SearchGroupKind): FoundGroup => ({ kind, rows: [], more: false, total: 0, placesOf: new Map(), timedOut: true, namesOnly: false });

export interface SearchPlacesInput {
  scope: SearchScope;
  query: SearchQuery;
  kind: SearchGroupKind;
  id: string;
  limit: number;
  fileText: boolean;
  afterOrd: number | null;
  tuning: SearchGroupsTuning;
  statement: RunningStatement;
  signal?: AbortSignal;
  hooks?: SearchGroupsHooks;
}

export type FoundPlaces = { kind: "not_found" } | { kind: "timed_out" } | { kind: "ok"; doc: DocumentRow; places: PlaceRow[]; more: boolean };

/** More parts of one document, `not_found` alike for one that doesn't exist and one the reader may not see. */
export async function runSearchPlacesInTx(tx: Tx, input: SearchPlacesInput): Promise<FoundPlaces> {
  const { kind, limit, tuning } = input;
  const deadline = performance.now() + tuning.groupMs;
  await setUpInTx(tx, tuning, input.statement);
  const result = await withinTime(tx, input.signal, async (sp): Promise<FoundPlaces> => {
    const run = runnerFor(sp, kind, deadline, input);
    const [doc] = await run<DocumentRow>("document", buildDocumentQuery(sp, kind, input.scope, input.id));
    if (doc === undefined) return { kind: "not_found" };
    const words = placeWordsOf(input.query);
    if (words.length === 0 || (kind !== "note" && !input.fileText)) return { kind: "ok", doc, places: [], more: false };
    const rows = await run<PlaceRow>("places", buildPlacesQuery({ kind, docs: [{ id: doc.id, noteId: doc.note_id }], words, afterOrd: input.afterOrd, limit: limit + 1 }));
    return { kind: "ok", doc, places: rows.slice(0, limit), more: rows.length > limit };
  });
  return result ?? { kind: "timed_out" };
}
