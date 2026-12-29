import { and, desc, eq, inArray, sql } from "drizzle-orm";
import type { EditActionResult } from "@knotebook/shared";
import type { Db } from "../../db/index.js";
import { aiEditSuggestions, noteAiEdits } from "../../db/schema.js";
import { errorSummaryFields } from "../../lib/redact-db-error.js";
import type { McpToolCtx } from "../../mcp/context.js";
import { resolveNoteAccess, UUID_RE } from "../../notes/service.js";
import { CHAT_AGENT_LABEL } from "../chat/notes/content.js";
import type { AnyPartialBlock } from "./types.js";
import { targetOf } from "./view.js";

/** Suggestions being written or dropped, by id. One object for every route that reads or decides them. */
export type ApplyingEdits = Set<string>;
/** `generating`: places a new suggestion is being made for. They read as waiting, but can't be decided meanwhile. */
export interface EditServiceDeps { db: Db; applying: ApplyingEdits; generating?: ReadonlySet<string> }

type Code = NonNullable<EditActionResult["code"]>;

/** No further place is begun once `budgetMs` has passed; the first always is, so sending the rest again gets further. */
const outOfTime = (from: number, budgetMs: number | undefined, begun: number): boolean => budgetMs !== undefined && begun > 0 && Date.now() - from >= budgetMs;

const done = (id: string): EditActionResult => ({ id, ok: true });
const refused = (id: string, code: Code): EditActionResult => ({ id, ok: false, code });
const normalized = (ids: readonly string[]): string[] => [...new Set(ids.map(id => id.toLowerCase()))];

async function findOwn(db: Db, userId: string, ids: readonly string[]) {
  const uuids = ids.filter(id => UUID_RE.test(id));
  if (uuids.length === 0) return [];
  return db.select().from(aiEditSuggestions).where(and(eq(aiEditSuggestions.userId, userId), inArray(aiEditSuggestions.id, uuids)));
}

/** Takes those of `ids` nobody else holds. No await inside, so two requests can't take the same one. */
function claim(applying: ApplyingEdits, ids: readonly string[]): Set<string> {
  const taken = new Set(ids.filter(id => !applying.has(id)));
  for (const id of taken) applying.add(id);
  return taken;
}

const canEdit = async (db: Db, userId: string, noteId: string): Promise<boolean> => (await resolveNoteAccess(db, userId, noteId)).permissions.edit;

/** The note is written by now, so a failure here must not read as "not applied". */
async function markApplied(db: Db, ctx: McpToolCtx, id: string, editId: string): Promise<void> {
  // Looked up rather than set: the record can be trimmed by now, and a failing foreign key would leave the row pending.
  const record = sql`(select ${noteAiEdits.id} from ${noteAiEdits} where ${noteAiEdits.id} = ${editId}::uuid)`;
  for (let attempt = 1; attempt <= 2; attempt++) {
    try {
      // Whatever the state: a newer suggestion can have dropped this one while it was being written.
      await db.update(aiEditSuggestions).set({ state: "applied", editId: record, blocks: [], reason: null, updatedAt: sql`now()` }).where(eq(aiEditSuggestions.id, id));
      return;
    } catch (err) {
      ctx.log.error({ userId: ctx.userId, suggestionId: id, editId, attempt, ...errorSummaryFields(err) }, "AI chat change could not be marked as applied");
    }
  }
}

async function applyOne(db: Db, ctx: McpToolCtx, id: string): Promise<EditActionResult> {
  // Read only now that the id is held: it may have been decided since the request looked.
  const [row] = await findOwn(db, ctx.userId, [id]);
  if (row === undefined) return refused(id, "not_found");
  if (row.state !== "pending") return refused(id, "already_decided");
  if (!(await canEdit(db, ctx.userId, row.noteId))) return refused(id, "forbidden");
  if (!ctx.writes.available) return refused(id, "failed");
  const out = await ctx.writes.applyPlannedEdit(ctx.log, {
    noteId: row.noteId, userId: ctx.userId, agentLabel: CHAT_AGENT_LABEL,
    edit: { target: targetOf(row), blocks: row.blocks as AnyPartialBlock[], leftOut: row.leftOut },
  });
  if (out.ok) {
    await markApplied(db, ctx, id, out.result.editId);
    return done(id);
  }
  switch (out.kind) {
    case "busy":
    case "parser_busy": return refused(id, "busy");
    case "gone": return refused(id, "forbidden");
    case "too_large": return refused(id, "too_large");
    case "apply": return refused(id, out.code === "target_changed" ? "changed" : "failed");
  }
}

/** Why a place that was to be written at once is still waiting. */
async function recordWaiting(db: Db, ctx: McpToolCtx, id: string, code: Code): Promise<void> {
  try {
    await db.update(aiEditSuggestions).set({ reason: code === "changed" ? "changed" : "failed", updatedAt: sql`now()` })
      .where(and(eq(aiEditSuggestions.id, id), eq(aiEditSuggestions.state, "pending")));
  } catch (err) {
    ctx.log.error({ userId: ctx.userId, suggestionId: id, ...errorSummaryFields(err) }, "AI chat change could not be marked as waiting");
  }
}

/**
 * Writes one place after another, in the order of `ids`; one that fails leaves the others alone. Never rejects once it has looked the
 * ids up.
 *
 * Places not begun stay as they are and are missing from the result: after `budgetMs`, or once `signal` is aborted.
 *
 * `automatic`: the caller has already put `ids` into `applying`; from this call on, taking them out is done here. A failure is then also
 * stored as the row's reason, and `budgetMs` doesn't apply.
 */
export async function applySuggestions(
  deps: EditServiceDeps,
  i: { ctx: McpToolCtx; ids: readonly string[]; automatic?: boolean; signal?: AbortSignal; budgetMs?: number },
): Promise<EditActionResult[]> {
  const { ctx } = i;
  const from = Date.now();
  const ids = normalized(i.ids);
  let held = new Set(i.automatic ? ids : []);
  try {
    const own = new Set((await findOwn(deps.db, ctx.userId, ids)).map(r => r.id));
    // Only the person's own: someone else's id must not read as busy, nor be held against its owner.
    if (!i.automatic) held = claim(deps.applying, ids.filter(id => own.has(id) && !deps.generating?.has(id)));
    const results: EditActionResult[] = [];
    for (const id of ids) {
      if (i.signal?.aborted || outOfTime(from, i.automatic ? undefined : i.budgetMs, results.length)) break;
      if (!own.has(id)) results.push(refused(id, "not_found"));
      else if (!held.has(id)) results.push(refused(id, "busy"));
      else {
        const result = await applyOne(deps.db, ctx, id).catch(err => {
          ctx.log.error({ userId: ctx.userId, suggestionId: id, ...errorSummaryFields(err) }, "AI chat change could not be applied");
          return refused(id, "failed");
        });
        if (i.automatic && result.code !== undefined) await recordWaiting(deps.db, ctx, id, result.code);
        results.push(result);
      }
    }
    return results;
  } finally {
    // Only after the rows say what happened, so a reader never sees a written place as waiting.
    for (const id of held) deps.applying.delete(id);
  }
}

export async function dropSuggestions(deps: EditServiceDeps, i: { userId: string; ids: readonly string[] }): Promise<EditActionResult[]> {
  const ids = normalized(i.ids);
  const own = new Set((await findOwn(deps.db, i.userId, ids)).map(r => r.id));
  // Held like a write: one starting meanwhile would otherwise read the row as still pending.
  const held = claim(deps.applying, ids.filter(id => own.has(id) && !deps.generating?.has(id)));
  try {
    const dropped = held.size === 0 ? [] : await deps.db
      .update(aiEditSuggestions)
      .set({ state: "dropped", blocks: [], updatedAt: sql`now()` })
      .where(and(eq(aiEditSuggestions.userId, i.userId), inArray(aiEditSuggestions.id, [...held]), eq(aiEditSuggestions.state, "pending")))
      .returning({ id: aiEditSuggestions.id });
    const gone = new Set(dropped.map(r => r.id));
    return ids.map(id => {
      if (!own.has(id)) return refused(id, "not_found");
      if (!held.has(id)) return refused(id, "busy");
      return gone.has(id) ? done(id) : refused(id, "already_decided");
    });
  } finally {
    for (const id of held) deps.applying.delete(id);
  }
}

async function revertOne(deps: EditServiceDeps, ctx: McpToolCtx, id: string): Promise<EditActionResult> {
  // Read per place: undoing an earlier one can have trimmed the record of this one.
  const [row] = await findOwn(deps.db, ctx.userId, [id]);
  if (row === undefined) return refused(id, "not_found");
  if (deps.applying.has(id)) return refused(id, "busy");
  if (row.state === "dropped") return refused(id, "already_decided");
  if (row.state !== "applied") return refused(id, "failed");
  if (!(await canEdit(deps.db, ctx.userId, row.noteId))) return refused(id, "forbidden");
  if (row.editId === null || !ctx.writes.available) return refused(id, "failed");
  const out = await ctx.writes.revert(ctx.log, { noteId: row.noteId, editId: row.editId, userId: ctx.userId, userHandle: ctx.userHandle, tokenId: null });
  if (out.ok) return done(id);
  switch (out.kind) {
    case "busy":
    case "parser_busy": return refused(id, "busy");
    case "gone": return refused(id, "forbidden");
    case "too_large": return refused(id, "too_large");
    case "apply":
      if (out.code === "already_reverted") return refused(id, "already_decided");
      return refused(id, out.code === "stale" ? "changed" : "failed");
  }
}

/**
 * The last written first, so that each finds the note as it left it. Results come in the order of `ids`; those not begun within
 * `budgetMs` are missing, and are the earlier written ones.
 */
export async function revertSuggestions(deps: EditServiceDeps, i: { ctx: McpToolCtx; ids: readonly string[]; budgetMs?: number }): Promise<EditActionResult[]> {
  const { ctx } = i;
  const from = Date.now();
  const ids = normalized(i.ids);
  const uuids = ids.filter(id => UUID_RE.test(id));
  const written = uuids.length === 0 ? [] : await deps.db
    .select({ id: aiEditSuggestions.id })
    .from(aiEditSuggestions)
    .innerJoin(noteAiEdits, eq(noteAiEdits.id, aiEditSuggestions.editId))
    .where(and(eq(aiEditSuggestions.userId, ctx.userId), inArray(aiEditSuggestions.id, uuids)))
    .orderBy(desc(noteAiEdits.createdAt), desc(noteAiEdits.id));
  const order = [...new Set([...written.map(r => r.id), ...ids])];
  const results = new Map<string, EditActionResult>();
  for (const id of order) {
    if (outOfTime(from, i.budgetMs, results.size)) break;
    results.set(id, await revertOne(deps, ctx, id).catch(err => {
      ctx.log.error({ userId: ctx.userId, suggestionId: id, ...errorSummaryFields(err) }, "AI chat change could not be reverted");
      return refused(id, "failed");
    }));
  }
  return ids.flatMap(id => results.get(id) ?? []);
}
