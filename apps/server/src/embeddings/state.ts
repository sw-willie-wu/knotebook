import { eq, sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { aiEmbeddingState, aiModels, aiProviders } from "../db/schema.js";
import type { VectorStore } from "./store.js";

export interface EmbeddingState {
  activeModelId: string | null;
  targetModelId: string | null;
  failureCount: number;
  lastError: string | null;
}

/** Consecutive failed rounds (without any note embedded) after which a switch is abandoned and the old model kept. */
export const MAX_SWITCH_FAILURES = 5;

async function ensureRow(db: Db): Promise<void> {
  await db.insert(aiEmbeddingState).values({ singleton: true }).onConflictDoNothing();
}

export async function getEmbeddingState(db: Db): Promise<EmbeddingState> {
  await ensureRow(db);
  const [row] = await db.select().from(aiEmbeddingState).where(eq(aiEmbeddingState.singleton, true));
  return { activeModelId: row!.activeModelId, targetModelId: row!.targetModelId, failureCount: row!.failureCount, lastError: row!.lastError };
}

export type ModelCheck = "ok" | "not_found" | "not_embedding" | "disabled" | "unsupported_provider";

/** An embedding model that can be chosen: purpose embedding, model and provider enabled, provider speaks the OpenAI embeddings API. */
export async function checkEmbeddingModel(db: Db, modelId: string): Promise<ModelCheck> {
  const [row] = await db
    .select({ purpose: aiModels.purpose, enabled: aiModels.enabled, providerEnabled: aiProviders.enabled, providerType: aiProviders.type })
    .from(aiModels)
    .innerJoin(aiProviders, eq(aiProviders.id, aiModels.providerId))
    .where(eq(aiModels.id, modelId));
  if (!row) return "not_found";
  if (row.purpose !== "embedding") return "not_embedding";
  if (!row.enabled || !row.providerEnabled) return "disabled";
  if (row.providerType !== "openai_compatible") return "unsupported_provider";
  return "ok";
}

export type RequestOutcome = "started" | "unchanged" | "cancelled";

/**
 * Choose the model search should use. A model other than the active one becomes the target and is computed in the background; the active model keeps serving meanwhile.
 * Asking for the active model while a switch runs cancels that switch. The caller has validated the model with `checkEmbeddingModel`.
 */
export async function requestEmbeddingModel(db: Db, store: VectorStore, modelId: string): Promise<RequestOutcome> {
  await ensureRow(db);
  const { outcome, drop } = await db.transaction(async tx => {
    const [cur] = await tx.select().from(aiEmbeddingState).where(eq(aiEmbeddingState.singleton, true)).for("update");
    const active = cur!.activeModelId;
    const target = cur!.targetModelId;
    if (modelId === target) return { outcome: "unchanged" as const, drop: null };
    if (modelId === active) {
      if (target === null) return { outcome: "unchanged" as const, drop: null };
      await tx.update(aiEmbeddingState).set({ targetModelId: null, failureCount: 0, lastError: null, updatedAt: sql`now()` }).where(eq(aiEmbeddingState.singleton, true));
      return { outcome: "cancelled" as const, drop: target };
    }
    await tx.update(aiEmbeddingState).set({ targetModelId: modelId, failureCount: 0, lastError: null, updatedAt: sql`now()` }).where(eq(aiEmbeddingState.singleton, true));
    return { outcome: "started" as const, drop: target };
  });
  if (drop !== null) await store.deleteModel(drop);
  return outcome;
}

/** Abandon a running switch and keep the active model; its partial vectors are deleted. Returns false when nothing was running. */
export async function cancelEmbeddingSwitch(db: Db, store: VectorStore, error: string | null = null): Promise<boolean> {
  await ensureRow(db);
  const dropped = await db.transaction(async tx => {
    const [cur] = await tx.select().from(aiEmbeddingState).where(eq(aiEmbeddingState.singleton, true)).for("update");
    if (cur!.targetModelId === null) return null;
    await tx.update(aiEmbeddingState).set({ targetModelId: null, failureCount: 0, lastError: error, updatedAt: sql`now()` }).where(eq(aiEmbeddingState.singleton, true));
    return cur!.targetModelId;
  });
  if (dropped === null) return false;
  await store.deleteModel(dropped);
  return true;
}

/** Turn semantic search off: cancel any switch and delete every vector. */
export async function disableEmbedding(db: Db, store: VectorStore): Promise<void> {
  await ensureRow(db);
  await db.update(aiEmbeddingState).set({ activeModelId: null, targetModelId: null, failureCount: 0, lastError: null, updatedAt: sql`now()` }).where(eq(aiEmbeddingState.singleton, true));
  await store.deleteModelsExcept([]);
}

/**
 * Switch `active` to `targetId` if it is still the target and `isComplete` (checked inside the transaction, which holds the state row) says nothing is left to embed.
 * The old model's vectors are deleted afterwards (no archive); a crash in between is cleaned by the next round.
 */
export async function completeSwitch(db: Db, store: VectorStore, targetId: string, isComplete: () => Promise<boolean>): Promise<boolean> {
  const result = await db.transaction(async tx => {
    const [cur] = await tx.select().from(aiEmbeddingState).where(eq(aiEmbeddingState.singleton, true)).for("update");
    if (cur!.targetModelId !== targetId) return null;
    if (!(await isComplete())) return null;
    await tx.update(aiEmbeddingState).set({ activeModelId: targetId, targetModelId: null, failureCount: 0, lastError: null, updatedAt: sql`now()` }).where(eq(aiEmbeddingState.singleton, true));
    return { old: cur!.activeModelId };
  });
  if (result === null) return false;
  if (result.old !== null && result.old !== targetId) await store.deleteModel(result.old);
  return true;
}

/** Progress made: clears the failure streak. */
export async function recordProgress(db: Db): Promise<void> {
  await db.update(aiEmbeddingState).set({ failureCount: 0 }).where(eq(aiEmbeddingState.singleton, true));
}

/** A failed round. For a target, the switch is abandoned after `MAX_SWITCH_FAILURES` in a row (old model kept); for the active model only the error is recorded. */
export async function recordFailure(db: Db, store: VectorStore, modelId: string, code: string): Promise<{ abandoned: boolean }> {
  const state = await getEmbeddingState(db);
  if (state.targetModelId === modelId) {
    const failures = state.failureCount + 1;
    if (failures >= MAX_SWITCH_FAILURES) {
      await cancelEmbeddingSwitch(db, store, code);
      return { abandoned: true };
    }
    await db.update(aiEmbeddingState).set({ failureCount: failures, lastError: code, updatedAt: sql`now()` }).where(eq(aiEmbeddingState.singleton, true));
    return { abandoned: false };
  }
  await db.update(aiEmbeddingState).set({ lastError: code, updatedAt: sql`now()` }).where(eq(aiEmbeddingState.singleton, true));
  return { abandoned: false };
}
