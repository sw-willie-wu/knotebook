// Runs under READ COMMITTED: the statement after the advisory lock takes a fresh snapshot, so it sees rows the previous holder committed.
import { asc, eq, sql } from "drizzle-orm";
import { PERSONAL_AI_ACTIONS_MAX, type PersonalAiActionDto } from "@knotebook/shared";
import type { Tx } from "../../db/tx.js";
import { personalAiActions } from "../../db/schema.js";

export const PERSONAL_AI_ACTION_COLUMNS = {
  id: personalAiActions.id,
  name: personalAiActions.name,
  instruction: personalAiActions.instruction,
};

export const PERSONAL_AI_ACTION_ORDER = [asc(personalAiActions.position), asc(personalAiActions.id)] as const;

export async function listPersonalAiActionsInTx(tx: Tx, userId: string): Promise<PersonalAiActionDto[]> {
  return tx
    .select(PERSONAL_AI_ACTION_COLUMNS)
    .from(personalAiActions)
    .where(eq(personalAiActions.userId, userId))
    .orderBy(...PERSONAL_AI_ACTION_ORDER);
}

/** A lock timeout throws 55P03; callers map it to 409 server_busy. */
export async function lockPersonalAiActionsInTx(tx: Tx, userId: string, lockTimeoutMs: number): Promise<void> {
  if (!Number.isInteger(lockTimeoutMs) || lockTimeoutMs <= 0) {
    throw new Error(`lockPersonalAiActionsInTx: lockTimeoutMs must be a positive integer (got ${lockTimeoutMs})`);
  }
  await tx.execute(sql`select set_config('lock_timeout', ${`${lockTimeoutMs}ms`}::text, true)`);
  await tx.execute(sql`select pg_advisory_xact_lock(hashtextextended('personal-ai-actions:' || ${userId}::text, 0))`);
  await tx.execute(sql`set local lock_timeout to default`);
}

export type CreatePersonalAiActionResult = { kind: "ok"; action: PersonalAiActionDto } | { kind: "limit" };

/** A duplicate name throws a unique violation on `personal_ai_actions_user_name_idx`; callers map it to 409. */
export async function createPersonalAiActionInTx(
  tx: Tx,
  userId: string,
  input: { name: string; instruction: string },
  lockTimeoutMs: number,
): Promise<CreatePersonalAiActionResult> {
  await lockPersonalAiActionsInTx(tx, userId, lockTimeoutMs);
  const [stats] = await tx
    .select({
      count: sql<number>`count(*)::int`,
      maxPosition: sql<number>`coalesce(max(${personalAiActions.position}), -1)::int`,
    })
    .from(personalAiActions)
    .where(eq(personalAiActions.userId, userId));
  if (stats!.count >= PERSONAL_AI_ACTIONS_MAX) return { kind: "limit" };
  const [action] = await tx
    .insert(personalAiActions)
    .values({ userId, name: input.name, instruction: input.instruction, position: stats!.maxPosition + 1 })
    .returning(PERSONAL_AI_ACTION_COLUMNS);
  return { kind: "ok", action: action! };
}

export type ReorderPersonalAiActionsResult = { kind: "ok"; actions: PersonalAiActionDto[] } | { kind: "conflict" };

/** `ids` must already be lowercase, the form Postgres returns uuids in. */
export async function reorderPersonalAiActionsInTx(
  tx: Tx,
  userId: string,
  ids: readonly string[],
  lockTimeoutMs: number,
): Promise<ReorderPersonalAiActionsResult> {
  await lockPersonalAiActionsInTx(tx, userId, lockTimeoutMs);
  const own = await tx.select({ id: personalAiActions.id }).from(personalAiActions).where(eq(personalAiActions.userId, userId));
  const ownIds = new Set(own.map(r => r.id));
  const isPermutation = ids.length === ownIds.size && new Set(ids).size === ids.length && ids.every(id => ownIds.has(id));
  if (!isPermutation) return { kind: "conflict" };
  await writePersonalAiActionPositionsInTx(tx, userId, ids);
  return { kind: "ok", actions: await listPersonalAiActionsInTx(tx, userId) };
}

export async function writePersonalAiActionPositionsInTx(tx: Tx, userId: string, ids: readonly string[]): Promise<void> {
  if (ids.length === 0) return;
  // No row-count check: a delete committed after the permutation check leaves fewer rows, which keep the requested order.
  await tx.execute(sql`
    update personal_ai_actions p set position = o.ord - 1
    from unnest(${sql.param([...ids])}::uuid[]) with ordinality as o(id, ord)
    where p.id = o.id and p.user_id = ${userId}::uuid
  `);
}
