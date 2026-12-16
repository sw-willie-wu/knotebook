import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { SESSION_COOKIE } from "@knotebook/shared";
import { eq } from "drizzle-orm";
import { buildTestApp, signTestSession } from "./helpers.js";
import { seedUser } from "./group-helpers.js";
import { seedIndexedNote } from "./search-helpers.js";
import { aiModels, aiProviders } from "./../src/db/schema.js";
import { createAiRuntime } from "../src/ai/runtime.js";
import { PgVectorStore } from "../src/embeddings/store.js";
import { runEmbeddingRound } from "../src/embeddings/scan.js";
import { createFakeEmbedding, roundDeps, seedEmbeddingModel } from "./embeddings-fake.js";

async function adminCtx() {
  const ctx = await buildTestApp();
  const admin = await seedUser(ctx.db, { isAdmin: true });
  const cookies = { [SESSION_COOKIE]: await signTestSession({ userId: admin.id, tv: 0 }) };
  return { ...ctx, admin, cookies };
}

describe("embedding models through the model CRUD", () => {
  it("POST accepts purpose embedding on an OpenAI-compatible provider, and rejects an anthropic provider", async () => {
    const { app, db, cookies } = await adminCtx();
    const [ok] = await db.insert(aiProviders).values({ id: randomUUID(), name: "O", type: "openai_compatible", baseUrl: "http://localhost:9/v1" }).returning();
    const [an] = await db.insert(aiProviders).values({ id: randomUUID(), name: "A", type: "anthropic", baseUrl: "http://localhost:9" }).returning();
    const res = await app.inject({ method: "POST", url: "/api/admin/ai/models", cookies, payload: { providerId: ok!.id, modelId: "text-emb", displayName: "Emb", purpose: "embedding" } });
    expect(res.statusCode).toBe(201);
    expect(res.json()).toMatchObject({ purpose: "embedding", isDefault: false });
    const bad = await app.inject({ method: "POST", url: "/api/admin/ai/models", cookies, payload: { providerId: an!.id, modelId: "x", displayName: "X", purpose: "embedding" } });
    expect(bad.statusCode).toBe(400);
    const junk = await app.inject({ method: "POST", url: "/api/admin/ai/models", cookies, payload: { providerId: ok!.id, modelId: "y", displayName: "Y", purpose: "other" } });
    expect(junk.statusCode).toBe(400);
  });

  it("isDefault is per purpose: a default embedding model doesn't clear the chat default", async () => {
    const { app, db, cookies } = await adminCtx();
    const [p] = await db.insert(aiProviders).values({ id: randomUUID(), name: "O", type: "openai_compatible", baseUrl: "http://localhost:9/v1" }).returning();
    const chat = await app.inject({ method: "POST", url: "/api/admin/ai/models", cookies, payload: { providerId: p!.id, modelId: "c", displayName: "C", isDefault: true } });
    const emb = await app.inject({ method: "POST", url: "/api/admin/ai/models", cookies, payload: { providerId: p!.id, modelId: "e", displayName: "E", purpose: "embedding", isDefault: true } });
    expect(emb.statusCode).toBe(201);
    const [row] = await db.select().from(aiModels).where(eq(aiModels.id, chat.json().id));
    expect(row!.isDefault).toBe(true);
  });

  it("PATCH can't change purpose, and an embedding model that is active or the target can't change model or provider", async () => {
    const { app, db, cookies } = await adminCtx();
    const m = await seedEmbeddingModel(db, "e1");
    const free = await app.inject({ method: "PATCH", url: `/api/admin/ai/models/${m.id}`, cookies, payload: { modelId: "e1b", purpose: "chat" } });
    expect(free.statusCode).toBe(200);
    expect(free.json()).toMatchObject({ modelId: "e1b", purpose: "embedding" });
    await app.inject({ method: "PUT", url: "/api/admin/ai/embedding", cookies, payload: { modelId: m.id } });
    const blocked = await app.inject({ method: "PATCH", url: `/api/admin/ai/models/${m.id}`, cookies, payload: { modelId: "other" } });
    expect(blocked.statusCode).toBe(409);
    expect(blocked.json().error.code).toBe("embedding_model_in_use");
    const same = await app.inject({ method: "PATCH", url: `/api/admin/ai/models/${m.id}`, cookies, payload: { modelId: "e1b", providerId: m.providerId, displayName: "Same ids" } });
    expect(same.statusCode).toBe(200);
    const rename = await app.inject({ method: "PATCH", url: `/api/admin/ai/models/${m.id}`, cookies, payload: { displayName: "New name" } });
    expect(rename.statusCode).toBe(200);
  });
});

describe("/api/admin/ai/embedding", () => {
  const endpoints = [
    { method: "GET", url: "/api/admin/ai/embedding" },
    { method: "PUT", url: "/api/admin/ai/embedding" },
    { method: "POST", url: "/api/admin/ai/embedding/cancel" },
    { method: "DELETE", url: "/api/admin/ai/embedding" },
  ] as const;
  for (const ep of endpoints) {
    it(`${ep.method} ${ep.url}: 401 signed out, 403 for a non-admin`, async () => {
      const { app, db } = await buildTestApp();
      expect((await app.inject({ method: ep.method, url: ep.url })).statusCode).toBe(401);
      const user = await seedUser(db);
      const cookies = { [SESSION_COOKIE]: await signTestSession({ userId: user.id, tv: 0 }) };
      expect((await app.inject({ method: ep.method, url: ep.url, cookies })).statusCode).toBe(403);
    });
  }

  it("starts idle; PUT starts a switch and kicks the sweep; progress and status follow the recompute", async () => {
    const { app, db, admin, cookies } = await adminCtx();
    await seedIndexedNote(db, { ownerId: admin.id }, "n", [{ id: "p", text: "hello" }]);
    expect((await app.inject({ method: "GET", url: "/api/admin/ai/embedding", cookies })).json()).toEqual({ activeModelId: null, targetModelId: null, status: "idle", lastError: null, progress: null });
    const m = await seedEmbeddingModel(db);
    const put = await app.inject({ method: "PUT", url: "/api/admin/ai/embedding", cookies, payload: { modelId: m.id } });
    expect(put.statusCode).toBe(200);
    expect(put.json()).toMatchObject({ targetModelId: m.id, status: "recomputing", progress: { done: 0, total: 1 } });
    await runEmbeddingRound(roundDeps(db, createFakeEmbedding()));
    expect((await app.inject({ method: "GET", url: "/api/admin/ai/embedding", cookies })).json()).toMatchObject({ activeModelId: m.id, targetModelId: null, status: "idle", progress: { done: 1, total: 1 } });
  });

  it("PUT rejects an unknown model, a chat model, a disabled model and a bad body", async () => {
    const { app, db, cookies } = await adminCtx();
    const put = (payload: unknown) => app.inject({ method: "PUT", url: "/api/admin/ai/embedding", cookies, payload: payload as object });
    expect((await put({})).statusCode).toBe(400);
    expect((await put({ modelId: randomUUID() })).statusCode).toBe(404);
    const m = await seedEmbeddingModel(db);
    await db.update(aiModels).set({ purpose: "chat" }).where(eq(aiModels.id, m.id));
    expect((await put({ modelId: m.id })).statusCode).toBe(400);
    await db.update(aiModels).set({ purpose: "embedding", enabled: false }).where(eq(aiModels.id, m.id));
    expect((await put({ modelId: m.id })).statusCode).toBe(400);
  });

  it("cancel keeps the active model and drops the target; with nothing running it is 409", async () => {
    const { app, db, admin, cookies } = await adminCtx();
    await seedIndexedNote(db, { ownerId: admin.id }, "n", [{ id: "p", text: "hello" }]);
    const a = await seedEmbeddingModel(db, "a");
    await app.inject({ method: "PUT", url: "/api/admin/ai/embedding", cookies, payload: { modelId: a.id } });
    await runEmbeddingRound(roundDeps(db, createFakeEmbedding()));
    expect((await app.inject({ method: "POST", url: "/api/admin/ai/embedding/cancel", cookies })).statusCode).toBe(409);
    const b = await seedEmbeddingModel(db, "b", { providerId: a.providerId });
    await app.inject({ method: "PUT", url: "/api/admin/ai/embedding", cookies, payload: { modelId: b.id } });
    const res = await app.inject({ method: "POST", url: "/api/admin/ai/embedding/cancel", cookies });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ activeModelId: a.id, targetModelId: null, status: "idle" });
  });

  it("DELETE turns semantic search off and removes the vectors", async () => {
    const { app, db, admin, cookies } = await adminCtx();
    await seedIndexedNote(db, { ownerId: admin.id }, "n", [{ id: "p", text: "hello" }]);
    const a = await seedEmbeddingModel(db, "a");
    await app.inject({ method: "PUT", url: "/api/admin/ai/embedding", cookies, payload: { modelId: a.id } });
    await runEmbeddingRound(roundDeps(db, createFakeEmbedding()));
    expect(await new PgVectorStore(db).countSections(a.id)).toBe(1);
    expect((await app.inject({ method: "DELETE", url: "/api/admin/ai/embedding", cookies })).statusCode).toBe(204);
    expect(await new PgVectorStore(db).countSections(a.id)).toBe(0);
    expect((await app.inject({ method: "GET", url: "/api/admin/ai/embedding", cookies })).json()).toMatchObject({ activeModelId: null });
  });

  it("the runtime kick is called after PUT", async () => {
    const ai = createAiRuntime();
    let kicks = 0;
    ai.kickEmbedding = () => void (kicks += 1);
    const { app, db } = await buildTestApp({ ai });
    const admin = await seedUser(db, { isAdmin: true });
    const cookies = { [SESSION_COOKIE]: await signTestSession({ userId: admin.id, tv: 0 }) };
    const m = await seedEmbeddingModel(db);
    await app.inject({ method: "PUT", url: "/api/admin/ai/embedding", cookies, payload: { modelId: m.id } });
    expect(kicks).toBe(1);
  });
});
