import { and, asc, eq, gt, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { aiModels, aiProviders, noteSearchSections, noteSearchState, notes } from "../db/schema.js";
import { AiKeyDecryptError, decryptApiKey } from "../ai/crypto.js";
import type { AiRuntime } from "../ai/runtime.js";
import { errorSummaryFields } from "../lib/redact-db-error.js";
import { fetchErrorSummary } from "../lib/fetch-error-summary.js";
import { EmbeddingError, defaultEmbeddingClientFactory, type EmbeddingClient, type EmbeddingClientFactory } from "./client.js";
import { completeSwitch, getEmbeddingState, recordFailure, recordProgress } from "./state.js";
import type { SectionVector, VectorStore } from "./store.js";
import { normalize } from "./vector.js";

/** Characters of one section sent to the model; the extractor already caps a note, but one section can still exceed a model's input limit (about 8k tokens, and CJK text is roughly one token per character). */
export const EMBED_MAX_CHARS = 4000;
const EMBED_BATCH = 32;
const NOTE_PAGE = 20;
export const EMBEDDING_SWEEP_INTERVAL_MS = 60_000;

export interface EmbeddingLogger {
  info(obj: object, msg: string): void;
  warn(obj: object, msg: string): void;
}

export interface EmbeddingRoundDeps {
  db: Db;
  store: VectorStore;
  log: EmbeddingLogger;
  appSecret: string;
  runtime: AiRuntime;
  clientFactory?: EmbeddingClientFactory;
  signal?: AbortSignal;
  afterNoteForTest?: (noteId: string) => void | Promise<void>;
}

export interface EmbeddingRoundResult {
  embedded: number;
  switched: boolean;
  failed: boolean;
  aborted: boolean;
}

// Live notes with an index row and at least one section. Trashed notes are skipped: search doesn't return them.
function eligible() {
  return and(
    isNull(notes.deletedAt),
    sql`exists (select 1 from ${noteSearchSections} s where s.note_id = ${noteSearchState.noteId} and s.source_kind = 'note')`,
  );
}

function freshFor(modelId: string) {
  return sql`exists (select 1 from note_embeddings e where e.model_id = ${modelId} and e.note_id = ${noteSearchState.noteId} and e.source_hash = ${noteSearchState.contentHash})`;
}

export async function embeddingProgress(db: Db, modelId: string): Promise<{ total: number; done: number }> {
  const [row] = await db
    .select({
      total: sql<number>`count(*)::int`,
      done: sql<number>`(count(*) filter (where ${freshFor(modelId)}))::int`,
    })
    .from(noteSearchState)
    .innerJoin(notes, eq(notes.id, noteSearchState.noteId))
    .where(eligible());
  return { total: row?.total ?? 0, done: row?.done ?? 0 };
}

async function countPending(db: Db, modelId: string): Promise<number> {
  const p = await embeddingProgress(db, modelId);
  return p.total - p.done;
}

class RoundFailure extends Error {
  constructor(readonly code: string) {
    super(code);
  }
}

/** The body already starts with the section's heading text, so the heading column isn't added again. */
function sectionText(body: string): string {
  return body.length > EMBED_MAX_CHARS ? body.slice(0, EMBED_MAX_CHARS) : body;
}

async function buildClient(deps: EmbeddingRoundDeps, modelId: string): Promise<{ client: EmbeddingClient } | { error: string }> {
  const [row] = await deps.db
    .select({ model: aiModels, provider: aiProviders })
    .from(aiModels)
    .innerJoin(aiProviders, eq(aiProviders.id, aiModels.providerId))
    .where(eq(aiModels.id, modelId));
  if (!row || row.model.purpose !== "embedding" || !row.model.enabled || !row.provider.enabled) return { error: "model_unavailable" };
  if (deps.runtime.degraded.has(row.provider.id)) return { error: "provider_unavailable" };
  let apiKey: string | undefined;
  if (row.provider.apiKeyEncrypted !== null) {
    try {
      apiKey = decryptApiKey(deps.appSecret, row.provider.apiKeyEncrypted, row.provider.id);
    } catch (err) {
      if (!(err instanceof AiKeyDecryptError)) throw err;
      deps.runtime.degraded.add(row.provider.id);
      return { error: "provider_unavailable" };
    }
  }
  try {
    return { client: (deps.clientFactory ?? defaultEmbeddingClientFactory)({ type: row.provider.type, baseUrl: row.provider.baseUrl, apiKey, modelId: row.model.modelId }) };
  } catch (err) {
    if (err instanceof EmbeddingError) return { error: err.code };
    throw err;
  }
}

async function embedNote(deps: EmbeddingRoundDeps, client: EmbeddingClient, modelId: string, noteId: string, hash: string, dims: { value: number | null }): Promise<boolean> {
  const sections = await deps.db
    .select({ sectionId: noteSearchSections.sectionId, body: noteSearchSections.body })
    .from(noteSearchSections)
    .where(and(eq(noteSearchSections.noteId, noteId), eq(noteSearchSections.sourceKind, "note")))
    .orderBy(asc(noteSearchSections.ord));
  const texts = sections.map(s => sectionText(s.body));
  const items: SectionVector[] = [];
  for (let i = 0; i < texts.length; i += EMBED_BATCH) {
    if (deps.signal?.aborted) return false;
    const vectors = await client.embed(texts.slice(i, i + EMBED_BATCH), deps.signal ?? new AbortController().signal);
    if (vectors.length !== Math.min(EMBED_BATCH, texts.length - i)) throw new RoundFailure("bad_response");
    for (const [k, raw] of vectors.entries()) {
      const unit = normalize(raw);
      if (unit === null) throw new RoundFailure("bad_response");
      dims.value ??= unit.length;
      if (unit.length !== dims.value) throw new RoundFailure("bad_response");
      items.push({ sectionId: sections[i + k]!.sectionId, vector: unit });
    }
  }
  // False when the note changed meanwhile: it stays a candidate with its new hash and is picked up next round.
  return deps.store.replaceNote(modelId, noteId, hash, items);
}

/** Embeds every stale note for one model. Returns the number embedded; throws RoundFailure on a provider or configuration failure. `stillWanted` is re-checked per page so a cancelled or replaced target stops promptly. */
async function processModel(deps: EmbeddingRoundDeps, modelId: string, stillWanted: () => Promise<boolean>): Promise<{ embedded: number; aborted: boolean }> {
  const built = await buildClient(deps, modelId);
  if ("error" in built) throw new RoundFailure(built.error);
  const dims = { value: await deps.store.dimensionsOf(modelId) };
  let after: string | null = null;
  let embedded = 0;
  for (;;) {
    if (deps.signal?.aborted) return { embedded, aborted: true };
    if (!(await stillWanted())) return { embedded, aborted: true };
    const page = await deps.db
      .select({ noteId: noteSearchState.noteId, hash: noteSearchState.contentHash })
      .from(noteSearchState)
      .innerJoin(notes, eq(notes.id, noteSearchState.noteId))
      .where(and(eligible(), sql`not ${freshFor(modelId)}`, after === null ? undefined : gt(noteSearchState.noteId, after)))
      .orderBy(asc(noteSearchState.noteId))
      .limit(NOTE_PAGE);
    if (page.length === 0) return { embedded, aborted: false };
    for (const { noteId, hash } of page) {
      if (deps.signal?.aborted) return { embedded, aborted: true };
      after = noteId;
      try {
        if (await embedNote(deps, built.client, modelId, noteId, hash, dims)) {
          embedded += 1;
          await recordProgress(deps.db);
        }
      } catch (err) {
        if (deps.signal?.aborted) return { embedded, aborted: true };
        if (err instanceof RoundFailure) throw err;
        if (err instanceof EmbeddingError) {
          deps.log.warn({ modelId, code: err.code, status: err.status, upstreamBody: err.detail }, "embedding request failed");
          throw new RoundFailure(err.code === "upstream_error" ? `upstream_${err.status ?? "error"}` : err.code);
        }
        // fetch network errors: log only the summary, the message can hold a credentialed URL.
        deps.log.warn({ modelId, ...fetchErrorSummary(err), ...errorSummaryFields(err) }, "embedding round failed");
        throw new RoundFailure("internal");
      }
      await deps.afterNoteForTest?.(noteId);
    }
  }
}

/** One pass: maintain the target (if a switch is running), then the active model. Never throws on provider failures; they are recorded in the state. */
export async function runEmbeddingRound(deps: EmbeddingRoundDeps): Promise<EmbeddingRoundResult> {
  const result: EmbeddingRoundResult = { embedded: 0, switched: false, failed: false, aborted: false };
  const state = await getEmbeddingState(deps.db);
  await deps.store.deleteModelsExcept([state.activeModelId, state.targetModelId].filter((x): x is string => x !== null));
  const models = [state.targetModelId, state.activeModelId].filter((x): x is string => x !== null);
  for (const modelId of models) {
    const isTarget = modelId === state.targetModelId;
    const stillWanted = async (): Promise<boolean> => {
      const s = await getEmbeddingState(deps.db);
      return s.targetModelId === modelId || s.activeModelId === modelId;
    };
    try {
      const r = await processModel(deps, modelId, stillWanted);
      result.embedded += r.embedded;
      if (r.aborted) {
        result.aborted = true;
        break;
      }
      if (isTarget && (await completeSwitch(deps.db, deps.store, modelId, async () => (await countPending(deps.db, modelId)) === 0))) {
        result.switched = true;
        deps.log.info({ modelId }, "embedding model switched");
      }
    } catch (err) {
      if (!(err instanceof RoundFailure)) throw err;
      result.failed = true;
      const { abandoned } = await recordFailure(deps.db, deps.store, modelId, err.code);
      deps.log.warn({ modelId, code: err.code, abandoned }, abandoned ? "embedding switch abandoned; keeping the previous model" : "embedding round failed");
    }
  }
  return result;
}

export interface EmbeddingSweep {
  stop(): void;
  /** Run a round now unless one is running (the admin route calls it after a change). */
  kick(): void;
}

/** First run now, then every intervalMs; a run still going when the next is due is skipped. stop() aborts the current run. Same shape as `startKnowledgeIndexSweep`. */
export function startEmbeddingSweep(
  deps: Omit<EmbeddingRoundDeps, "signal">,
  opts: { intervalMs?: number; afterRunForTest?: (r: EmbeddingRoundResult) => void | Promise<void> } = {},
): EmbeddingSweep {
  const abort = new AbortController();
  let running = false;
  const run = async (): Promise<void> => {
    if (running || abort.signal.aborted) return;
    running = true;
    try {
      const result = await runEmbeddingRound({ ...deps, signal: abort.signal });
      await opts.afterRunForTest?.(result);
    } catch (err) {
      try {
        deps.log.warn(errorSummaryFields(err), "embedding round aborted");
      } catch {
        /* logger threw: nowhere to log */
      }
    } finally {
      running = false;
    }
  };
  void run();
  const timer = setInterval(() => void run(), opts.intervalMs ?? EMBEDDING_SWEEP_INTERVAL_MS);
  timer.unref();
  deps.runtime.kickEmbedding = () => void run();
  return {
    stop(): void {
      abort.abort();
      clearInterval(timer);
      deps.runtime.kickEmbedding = undefined;
    },
    kick: () => void run(),
  };
}
