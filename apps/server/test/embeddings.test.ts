import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { freshDb } from "./helpers.js";
import { seedNote, seedUser } from "./group-helpers.js";
import { extractOf, seedIndexedNote, seedNoteState, setNoteState } from "./search-helpers.js";
import { searchDoc } from "./search-doc.js";
import { writeSearchIndex } from "../src/notes/search-index.js";
import { aiEmbeddingState, aiModels, noteEmbeddings, notes } from "../src/db/schema.js";
import { PgVectorStore } from "../src/embeddings/store.js";
import { MAX_SWITCH_FAILURES, cancelEmbeddingSwitch, checkEmbeddingModel, disableEmbedding, getEmbeddingState, requestEmbeddingModel } from "../src/embeddings/state.js";
import { embeddingProgress, runEmbeddingRound, startEmbeddingSweep } from "../src/embeddings/scan.js";
import { EmbeddingError } from "../src/embeddings/client.js";
import { createAiRuntime } from "../src/ai/runtime.js";
import { createFakeEmbedding, fakeVector, noopLog, roundDeps, seedEmbeddingModel } from "./embeddings-fake.js";
import { normalize } from "../src/embeddings/vector.js";

const BLOCKS = [{ id: "p", text: "aaa intro" }, { id: "h", type: "heading", text: "Bee" }, { id: "q", text: "bbb body" }];

async function setup() {
  const { db } = await freshDb();
  const u = await seedUser(db);
  const store = new PgVectorStore(db);
  return { db, u, store };
}
const rowsOf = (db: Awaited<ReturnType<typeof setup>>["db"], modelId: string) => db.select().from(noteEmbeddings).where(eq(noteEmbeddings.modelId, modelId));

describe("PgVectorStore", () => {
  it("replaceNote writes unit vectors, search ranks by cosine and honours noteIds and limit", async () => {
    const { db, u, store } = await setup();
    const m = await seedEmbeddingModel(db);
    const n1 = await seedIndexedNote(db, { ownerId: u.id }, "one", [{ id: "x", text: "x" }]);
    const n2 = await seedIndexedNote(db, { ownerId: u.id }, "two", [{ id: "y", text: "y" }]);
    const hashOf = async (id: string) => (await db.query.noteSearchState.findFirst({ where: (t, { eq: e }) => e(t.noteId, id) }))!.contentHash;
    expect(await store.replaceNote(m.id, n1.id, await hashOf(n1.id), [{ sectionId: "x", vector: normalize([1, 0])! }])).toBe(true);
    expect(await store.replaceNote(m.id, n2.id, await hashOf(n2.id), [{ sectionId: "y", vector: normalize([1, 1])! }, { sectionId: "z", vector: normalize([0, 1])! }])).toBe(true);
    const q = normalize([1, 0.1])!;
    const hits = await store.search(m.id, q, { limit: 2 });
    expect(hits.map(h => `${h.noteId}/${h.sectionId}`)).toEqual([`${n1.id}/x`, `${n2.id}/y`]);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
    expect(await store.search(m.id, q, { limit: 5, noteIds: [n2.id] })).toHaveLength(2);
    expect(await store.search(m.id, q, { limit: 5, noteIds: [] })).toEqual([]);
    expect(await store.search(m.id, normalize([1, 0, 0])!, { limit: 5 })).toEqual([]);
    expect(await store.dimensionsOf(m.id)).toBe(2);
    expect(await store.countSections(m.id)).toBe(3);
  });

  it("replaceNote refuses (writes nothing) when the note's index hash changed or the note is gone", async () => {
    const { db, u, store } = await setup();
    const m = await seedEmbeddingModel(db);
    const n = await seedIndexedNote(db, { ownerId: u.id }, "n", [{ id: "x", text: "x" }]);
    expect(await store.replaceNote(m.id, n.id, "stale-hash", [{ sectionId: "x", vector: normalize([1])! }])).toBe(false);
    expect(await store.replaceNote(m.id, "00000000-0000-4000-8000-0000000000aa", "h", [])).toBe(false);
    expect(await store.countSections(m.id)).toBe(0);
  });

  it("deleting a note or a model cascades; deleteModelsExcept keeps only the listed models", async () => {
    const { db, u, store } = await setup();
    const a = await seedEmbeddingModel(db, "a");
    const b = await seedEmbeddingModel(db, "b");
    const n = await seedIndexedNote(db, { ownerId: u.id }, "n", [{ id: "x", text: "x" }]);
    const hash = (await db.query.noteSearchState.findFirst())!.contentHash;
    for (const m of [a, b]) await store.replaceNote(m.id, n.id, hash, [{ sectionId: "x", vector: normalize([1])! }]);
    await store.deleteModelsExcept([a.id]);
    expect(await store.countSections(a.id)).toBe(1);
    expect(await store.countSections(b.id)).toBe(0);
    await db.delete(notes).where(eq(notes.id, n.id));
    expect(await store.countSections(a.id)).toBe(0);
  });
});

describe("embedding round: first model", () => {
  it("embeds every note with sections, then makes the model active; each section is sent as its body", async () => {
    const { db, u } = await setup();
    const n = await seedIndexedNote(db, { ownerId: u.id }, "n", BLOCKS);
    const empty = await seedNote(db, { ownerId: u.id });
    await seedNoteState(db, empty.id, searchDoc([]), 1);
    const m = await seedEmbeddingModel(db);
    const fake = createFakeEmbedding();
    await requestEmbeddingModel(db, new PgVectorStore(db), m.id);
    expect(await getEmbeddingState(db)).toMatchObject({ activeModelId: null, targetModelId: m.id });

    const r = await runEmbeddingRound(roundDeps(db, fake));
    expect(r).toMatchObject({ embedded: 1, switched: true, failed: false });
    expect(await getEmbeddingState(db)).toMatchObject({ activeModelId: m.id, targetModelId: null, lastError: null });
    const rows = await rowsOf(db, m.id);
    expect(rows.map(x => x.sectionId).sort()).toEqual(["_top", "h"]);
    expect(rows.every(x => x.noteId === n.id && x.dims === 4)).toBe(true);
    expect(fake.calls.flatMap(c => c.texts)).toEqual(["aaa intro", "Bee\nbbb body"]);
    expect(await embeddingProgress(db, m.id)).toEqual({ total: 1, done: 1 });
  });

  it("a second round with nothing changed makes no provider call; an edited note is re-embedded; a trashed note is skipped", async () => {
    const { db, u } = await setup();
    const n = await seedIndexedNote(db, { ownerId: u.id }, "n", BLOCKS);
    const trashed = await seedIndexedNote(db, { ownerId: u.id }, "t", [{ id: "p", text: "gone" }]);
    await db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, trashed.id));
    const m = await seedEmbeddingModel(db);
    const fake = createFakeEmbedding();
    await requestEmbeddingModel(db, new PgVectorStore(db), m.id);
    await runEmbeddingRound(roundDeps(db, fake));
    expect((await rowsOf(db, m.id)).some(x => x.noteId === trashed.id)).toBe(false);

    fake.calls.length = 0;
    expect((await runEmbeddingRound(roundDeps(db, fake))).embedded).toBe(0);
    expect(fake.calls).toEqual([]);

    const next = [{ id: "p", text: "ccc changed" }];
    const doc = searchDoc(next);
    await setNoteState(db, n.id, doc, 2);
    await writeSearchIndex(db, n.id, 2, extractOf(next));
    expect((await runEmbeddingRound(roundDeps(db, fake))).embedded).toBe(1);
    const rows = await rowsOf(db, m.id);
    expect(rows.map(x => x.sectionId)).toEqual(["_top"]);
    expect(fake.calls.flatMap(c => c.texts)).toEqual(["ccc changed"]);
  });

  it("a note edited while its embedding request is in flight is not written under the new hash", async () => {
    const { db, u } = await setup();
    const n = await seedIndexedNote(db, { ownerId: u.id }, "n", BLOCKS);
    const m = await seedEmbeddingModel(db);
    const fake = createFakeEmbedding();
    await requestEmbeddingModel(db, new PgVectorStore(db), m.id);
    const base = fake.factory;
    let edited = false;
    const r = await runEmbeddingRound(
      roundDeps(db, fake, {
        clientFactory: p => {
          const c = base(p);
          return {
            async embed(texts, signal) {
              const out = await c.embed(texts, signal);
              if (!edited) {
                edited = true;
                const doc = searchDoc([{ id: "p", text: "ddd new" }]);
                await setNoteState(db, n.id, doc, 2);
                await writeSearchIndex(db, n.id, 2, extractOf([{ id: "p", text: "ddd new" }]));
              }
              return out;
            },
          };
        },
      }),
    );
    expect(r.embedded).toBe(0);
    expect(r.switched).toBe(false);
    expect(await rowsOf(db, m.id)).toEqual([]);
    expect((await runEmbeddingRound(roundDeps(db, fake))).switched).toBe(true);
  });
});

describe("embedding round: abort", () => {
  it("an aborted signal stops before the next note and keeps the switch pending", async () => {
    const { db, u } = await setup();
    for (let i = 0; i < 3; i++) await seedIndexedNote(db, { ownerId: u.id }, `n${i}`, [{ id: "p", text: `note ${i}` }]);
    const m = await seedEmbeddingModel(db);
    await requestEmbeddingModel(db, new PgVectorStore(db), m.id);
    const ac = new AbortController();
    const r = await runEmbeddingRound(roundDeps(db, createFakeEmbedding(), { signal: ac.signal, afterNoteForTest: () => ac.abort() }));
    expect(r).toMatchObject({ embedded: 1, aborted: true, switched: false });
    expect(await getEmbeddingState(db)).toMatchObject({ activeModelId: null, targetModelId: m.id });
    expect((await runEmbeddingRound(roundDeps(db, createFakeEmbedding()))).switched).toBe(true);
  });
});

describe("model switch", () => {
  async function withActive() {
    const ctx = await setup();
    const { db, u, store } = ctx;
    const note = await seedIndexedNote(db, { ownerId: u.id }, "n", BLOCKS);
    const oldM = await seedEmbeddingModel(db, "small");
    await requestEmbeddingModel(db, store, oldM.id);
    await runEmbeddingRound(roundDeps(db, createFakeEmbedding()));
    expect((await getEmbeddingState(db)).activeModelId).toBe(oldM.id);
    const newM = await seedEmbeddingModel(db, "big-1", { providerId: oldM.providerId });
    return { ...ctx, note, oldM, newM };
  }

  it("success: the old model keeps serving until the new one is complete, then the old vectors are deleted", async () => {
    const { db, store, oldM, newM } = await withActive();
    expect(await requestEmbeddingModel(db, store, newM.id)).toBe("started");
    const seen: Array<{ active: string | null; oldRows: number }> = [];
    const fake = createFakeEmbedding();
    await runEmbeddingRound(
      roundDeps(db, fake, {
        afterNoteForTest: async () => {
          seen.push({ active: (await getEmbeddingState(db)).activeModelId, oldRows: (await rowsOf(db, oldM.id)).length });
        },
      }),
    );
    expect(seen).toEqual([{ active: oldM.id, oldRows: 2 }]);
    expect(await getEmbeddingState(db)).toMatchObject({ activeModelId: newM.id, targetModelId: null });
    expect(await rowsOf(db, oldM.id)).toEqual([]);
    expect((await rowsOf(db, newM.id)).every(r => r.dims === 5)).toBe(true);
  });

  it("failure: the old model and its vectors stay; the switch is abandoned after repeated failed rounds with the error code recorded", async () => {
    const { db, store, oldM, newM } = await withActive();
    await requestEmbeddingModel(db, store, newM.id);
    const fake = createFakeEmbedding();
    fake.failing.set("big-1", new EmbeddingError("upstream_error", 401, "nope"));
    for (let i = 1; i < MAX_SWITCH_FAILURES; i++) {
      expect((await runEmbeddingRound(roundDeps(db, fake))).failed).toBe(true);
      expect(await getEmbeddingState(db)).toMatchObject({ activeModelId: oldM.id, targetModelId: newM.id, failureCount: i, lastError: "upstream_401" });
    }
    await runEmbeddingRound(roundDeps(db, fake));
    expect(await getEmbeddingState(db)).toMatchObject({ activeModelId: oldM.id, targetModelId: null, lastError: "upstream_401" });
    expect(await rowsOf(db, newM.id)).toEqual([]);
    expect((await rowsOf(db, oldM.id)).length).toBe(2);
  });

  it("a failing round that follows progress does not count toward abandonment", async () => {
    const { db, store, newM } = await withActive();
    await requestEmbeddingModel(db, store, newM.id);
    await db.update(aiEmbeddingState).set({ failureCount: MAX_SWITCH_FAILURES - 1 });
    const r = await runEmbeddingRound(roundDeps(db, createFakeEmbedding()));
    expect(r.switched).toBe(true);
    expect((await getEmbeddingState(db)).failureCount).toBe(0);
  });

  it("cancel: the target is dropped with its partial vectors and the old model stays", async () => {
    const { db, u, store, oldM, newM } = await withActive();
    await seedIndexedNote(db, { ownerId: u.id }, "n2", [{ id: "p", text: "second" }]);
    await requestEmbeddingModel(db, store, newM.id);
    const ac = new AbortController();
    await runEmbeddingRound(roundDeps(db, createFakeEmbedding(), { signal: ac.signal, afterNoteForTest: () => ac.abort() }));
    expect((await rowsOf(db, newM.id)).length).toBeGreaterThan(0);
    expect(await cancelEmbeddingSwitch(db, store)).toBe(true);
    expect(await getEmbeddingState(db)).toMatchObject({ activeModelId: oldM.id, targetModelId: null });
    expect(await rowsOf(db, newM.id)).toEqual([]);
    expect(await cancelEmbeddingSwitch(db, store)).toBe(false);
  });

  it("choosing the active model again cancels a running switch; choosing the target again changes nothing", async () => {
    const { db, store, oldM, newM } = await withActive();
    expect(await requestEmbeddingModel(db, store, oldM.id)).toBe("unchanged");
    await requestEmbeddingModel(db, store, newM.id);
    expect(await requestEmbeddingModel(db, store, newM.id)).toBe("unchanged");
    expect(await requestEmbeddingModel(db, store, oldM.id)).toBe("cancelled");
    expect(await getEmbeddingState(db)).toMatchObject({ activeModelId: oldM.id, targetModelId: null });
  });

  it("retargeting mid-switch drops the previous target's vectors; a round stops using a target that was replaced", async () => {
    const { db, store, newM, oldM } = await withActive();
    const third = await seedEmbeddingModel(db, "big-2", { providerId: oldM.providerId });
    await requestEmbeddingModel(db, store, newM.id);
    const ac = new AbortController();
    await runEmbeddingRound(roundDeps(db, createFakeEmbedding(), { signal: ac.signal, afterNoteForTest: () => ac.abort() }));
    await requestEmbeddingModel(db, store, third.id);
    expect(await rowsOf(db, newM.id)).toEqual([]);
    expect((await getEmbeddingState(db)).targetModelId).toBe(third.id);
  });

  it("deleting the target model through the database clears the pointer and the next round keeps the old model", async () => {
    const { db, store, oldM, newM } = await withActive();
    await requestEmbeddingModel(db, store, newM.id);
    await db.delete(aiModels).where(eq(aiModels.id, newM.id));
    const r = await runEmbeddingRound(roundDeps(db, createFakeEmbedding()));
    expect(r.failed).toBe(false);
    expect(await getEmbeddingState(db)).toMatchObject({ activeModelId: oldM.id, targetModelId: null });
  });

  it("leftover vectors of a model that is neither active nor target are removed by the next round", async () => {
    const { db, note, newM } = await withActive();
    const hash = (await db.query.noteSearchState.findFirst({ where: (t, { eq: e }) => e(t.noteId, note.id) }))!.contentHash;
    await new PgVectorStore(db).replaceNote(newM.id, note.id, hash, [{ sectionId: "_top", vector: normalize(fakeVector("x"))! }]);
    await runEmbeddingRound(roundDeps(db, createFakeEmbedding()));
    expect(await rowsOf(db, newM.id)).toEqual([]);
  });

  it("disable deletes every vector and clears both pointers", async () => {
    const { db, store, oldM } = await withActive();
    await disableEmbedding(db, store);
    expect(await getEmbeddingState(db)).toMatchObject({ activeModelId: null, targetModelId: null });
    expect(await rowsOf(db, oldM.id)).toEqual([]);
  });
});

describe("provider problems", () => {
  it("a provider whose key can't be decrypted fails the round without calling the client", async () => {
    const { db, u, store } = await setup();
    await seedIndexedNote(db, { ownerId: u.id }, "n", BLOCKS);
    const m = await seedEmbeddingModel(db);
    await requestEmbeddingModel(db, store, m.id);
    const runtime = createAiRuntime();
    runtime.degraded.add(m.providerId);
    const fake = createFakeEmbedding();
    const r = await runEmbeddingRound(roundDeps(db, fake, { runtime }));
    expect(r.failed).toBe(true);
    expect(fake.calls).toEqual([]);
    expect((await getEmbeddingState(db)).lastError).toBe("provider_unavailable");
  });

  it("an anthropic provider can't be chosen, and a chat model isn't an embedding model", async () => {
    const { db } = await setup();
    const a = await seedEmbeddingModel(db, "x", { type: "anthropic" });
    expect(await checkEmbeddingModel(db, a.id)).toBe("unsupported_provider");
    await db.update(aiModels).set({ purpose: "chat" }).where(eq(aiModels.id, a.id));
    expect(await checkEmbeddingModel(db, a.id)).toBe("not_embedding");
    expect(await checkEmbeddingModel(db, "00000000-0000-4000-8000-0000000000aa")).toBe("not_found");
  });
});

describe("sweep", () => {
  it("runs a first round at once, skips a tick while a round is still running, and stop() aborts the running round", async () => {
    const { db, u, store } = await setup();
    await seedIndexedNote(db, { ownerId: u.id }, "n", BLOCKS);
    const m = await seedEmbeddingModel(db);
    await requestEmbeddingModel(db, store, m.id);
    let release!: () => void;
    const gate = new Promise<void>(res => (release = res));
    let rounds = 0;
    let reachedAbort = false;
    const fake = createFakeEmbedding();
    const runtime = createAiRuntime();
    const sweep = startEmbeddingSweep(
      {
        db,
        store,
        log: noopLog,
        appSecret: "a".repeat(64),
        runtime,
        clientFactory: fake.factory,
        afterNoteForTest: async () => {
          rounds += 1;
          await gate;
        },
      },
      { intervalMs: 20, afterRunForTest: r => void (reachedAbort = r.aborted) },
    );
    expect(runtime.kickEmbedding).toBeTypeOf("function");
    await new Promise(r => setTimeout(r, 120));
    expect(rounds).toBe(1);
    sweep.stop();
    expect(runtime.kickEmbedding).toBeUndefined();
    release();
    await new Promise(r => setTimeout(r, 100));
    expect(reachedAbort).toBe(true);
    expect((await getEmbeddingState(db)).activeModelId).toBeNull();
  });
});
