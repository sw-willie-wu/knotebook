import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { eq } from "drizzle-orm";
import { SESSION_COOKIE } from "@knotebook/shared";
import { buildTestApp, signTestSession, testConfig } from "./helpers.js";
import { aiModels, aiProviders, users } from "../src/db/schema.js";
import type { Db } from "../src/db/index.js";
import { hashPassword } from "../src/auth/password.js";
import { encryptApiKey } from "../src/ai/crypto.js";
import { createAiRuntime } from "../src/ai/runtime.js";
import { callReply, startFakeUpstream, textReply, writeSse, type FakeHandler } from "./unit/chat-upstream-fake.js";

async function insertUser(db: Db, isAdmin = true) {
  const [u] = await db
    .insert(users)
    .values({ email: `user-${randomUUID()}@example.com`, displayName: "Test User", isAdmin, passwordHash: await hashPassword("correct-horse-battery") })
    .returning();
  return u!;
}

const cookieFor = (userId: string) => signTestSession({ userId, tv: 0 });

async function insertProvider(db: Db, overrides: Partial<typeof aiProviders.$inferInsert> = {}) {
  const [row] = await db
    .insert(aiProviders)
    .values({ id: overrides.id ?? randomUUID(), name: "P", type: overrides.type ?? "openai_compatible", baseUrl: overrides.baseUrl ?? "http://127.0.0.1:9/v1", apiKeyEncrypted: overrides.apiKeyEncrypted ?? null })
    .returning();
  return row!;
}

async function insertModel(db: Db, providerId: string, modelId = "m") {
  const [row] = await db.insert(aiModels).values({ providerId, modelId, displayName: "M", purpose: "chat" }).returning();
  return row!;
}

const pingThenText: FakeHandler = (body, res) => writeSse(res, body.tools ? callReply("ping", {}) : textReply("pong"));

type LogLine = { msg?: string; obj: Record<string, unknown>; level: number };
async function setup(runtime = createAiRuntime()) {
  const lines: LogLine[] = [];
  const { app, db } = await buildTestApp(
    { ai: runtime },
    {
      logger: {
        level: "info",
        hooks: {
          logMethod(args: unknown[], method: (...a: unknown[]) => void, level: number) {
            const [obj, msg] = args as [Record<string, unknown>, string | undefined];
            if (typeof obj === "object" && obj !== null) lines.push({ msg, obj, level });
            method.apply(this, args as never[]);
          },
        },
      },
    }
  );
  const cookie = await cookieFor((await insertUser(db)).id);
  const as = (c: string) => ({ cookies: { [SESSION_COOKIE]: c } });
  const check = (id: string, c = cookie) => app.inject({ method: "POST", url: `/api/admin/ai/models/${id}/tool-check`, ...as(c) });
  const listed = async (id: string) => {
    const res = await app.inject({ method: "GET", url: "/api/admin/ai/models", ...as(cookie) });
    expect(res.statusCode).toBe(200);
    return { raw: res.body, model: (res.json() as { models: Array<{ id: string; toolCheck: unknown }> }).models.find(m => m.id === id)! };
  };
  const patch = (url: string, payload: Record<string, unknown>) => app.inject({ method: "PATCH", url, payload, ...as(cookie) });
  return { app, db, cookie, lines, check, listed, patch, runtime };
}

describe("POST /api/admin/ai/models/:id/tool-check", () => {
  it("403 for a non-admin; 404 for an unknown or non-UUID id; 400 for a model on an Anthropic provider", async () => {
    const { db, check } = await setup();
    const member = await cookieFor((await insertUser(db, false)).id);
    const model = await insertModel(db, (await insertProvider(db)).id);
    expect((await check(model.id, member)).statusCode).toBe(403);
    const unknown = await check(randomUUID());
    expect([unknown.statusCode, unknown.json()]).toEqual([404, { error: { code: "not_found", message: "No AI model with that id." } }]);
    expect((await check("not-a-uuid")).statusCode).toBe(404);
    const anthropic = await insertModel(db, (await insertProvider(db, { type: "anthropic" })).id);
    const res = await check(anthropic.id);
    expect([res.statusCode, res.json()]).toEqual([400, { error: { code: "invalid_body", message: "Chat works only with OpenAI-compatible providers." } }]);
  });

  it("supported → 200, the three columns are set and the model list shows a fresh result; the key is sent as a bearer token", async () => {
    const { db, check, listed } = await setup();
    const up = await startFakeUpstream(pingThenText);
    const id = randomUUID();
    await insertProvider(db, { id, baseUrl: up.baseUrl, apiKeyEncrypted: encryptApiKey(testConfig.appSecret, "sk-check", id) });
    const model = await insertModel(db, id, "model-x");
    const res = await check(model.id);
    expect(res.statusCode).toBe(200);
    const body = res.json() as { result: string; checkedAt: string };
    expect(body).toEqual({ result: "supported", checkedAt: expect.stringMatching(/^\d{4}-\d\d-\d\dT/) });
    expect(up.requests.map(r => r.model)).toEqual(["model-x", "model-x"]);
    expect(up.headers.map(h => h.authorization)).toEqual(["Bearer sk-check", "Bearer sk-check"]);
    const [row] = await db.select().from(aiModels).where(eq(aiModels.id, model.id));
    expect(row!.toolCheck).toBe("supported");
    expect(row!.toolCheckAt!.toISOString()).toBe(body.checkedAt);
    expect(row!.toolCheckFingerprint).toMatch(/^[0-9a-f]{64}$/);
    expect((await listed(model.id)).model.toolCheck).toEqual({ result: "supported", checkedAt: body.checkedAt, stale: false });
  });

  it("every kind of settings change makes the result stale", async () => {
    const { db, check, listed, patch } = await setup();
    const a = await startFakeUpstream(pingThenText);
    const b = await startFakeUpstream(pingThenText);
    const pid = randomUUID();
    await insertProvider(db, { id: pid, baseUrl: a.baseUrl, apiKeyEncrypted: encryptApiKey(testConfig.appSecret, "sk-same", pid) });
    const model = await insertModel(db, pid);
    const stale = async () => ((await listed(model.id)).model.toolCheck as { stale: boolean }).stale;
    const recheck = async () => {
      expect((await check(model.id)).statusCode).toBe(200);
      expect(await stale()).toBe(false);
    };

    await recheck();
    expect((await patch(`/api/admin/ai/providers/${pid}`, { baseUrl: b.baseUrl })).statusCode).toBe(200);
    expect(await stale()).toBe(true);

    await recheck();
    expect((await patch(`/api/admin/ai/providers/${pid}`, { apiKey: "sk-same" })).statusCode).toBe(200);
    expect(await stale()).toBe(true);

    await recheck();
    expect((await patch(`/api/admin/ai/models/${model.id}`, { modelId: "m-renamed" })).statusCode).toBe(200);
    expect(await stale()).toBe(true);

    await recheck();
    const other = await insertProvider(db, { baseUrl: a.baseUrl.replace("/v1", "/v2") });
    expect((await patch(`/api/admin/ai/models/${model.id}`, { providerId: other.id })).statusCode).toBe(200);
    expect(await stale()).toBe(true);
  });

  it("401 or 403 → 502 with the key message; the earlier result and its time stay as they were", async () => {
    const { db, check } = await setup();
    for (const status of [401, 403]) {
      let reject = false;
      const up = await startFakeUpstream((body, res) => {
        if (reject) { res.writeHead(status); res.end("bad key"); return; }
        pingThenText(body, res, 0);
      });
      const model = await insertModel(db, (await insertProvider(db, { baseUrl: up.baseUrl })).id);
      expect((await check(model.id)).statusCode).toBe(200);
      const [before] = await db.select().from(aiModels).where(eq(aiModels.id, model.id));
      reject = true;
      const res = await check(model.id);
      expect([res.statusCode, res.json()]).toEqual([502, { error: { code: "upstream_error", message: "The AI provider rejected the API key." } }]);
      const [after] = await db.select().from(aiModels).where(eq(aiModels.id, model.id));
      expect([after!.toolCheck, after!.toolCheckAt, after!.toolCheckFingerprint]).toEqual([before!.toolCheck, before!.toolCheckAt, before!.toolCheckFingerprint]);
    }
  });

  it("500 with a 3,000-character body → 502; only the log gets the body, cut to 2,048 characters, and no log line has the key", async () => {
    const { db, check, lines } = await setup();
    const up = await startFakeUpstream((_b, res) => { res.writeHead(500); res.end("Q".repeat(2_048) + "T".repeat(952)); });
    const pid = randomUUID();
    await insertProvider(db, { id: pid, baseUrl: up.baseUrl, apiKeyEncrypted: encryptApiKey(testConfig.appSecret, "sk-hidden", pid) });
    const model = await insertModel(db, pid);
    const res = await check(model.id);
    expect([res.statusCode, res.json()]).toEqual([502, { error: { code: "upstream_error", message: "The AI provider returned an error, or couldn't be reached." } }]);
    expect(res.body).not.toContain("QQQQ");
    const line = lines.find(l => l.msg === "AI chat capability check failed");
    expect(line?.obj).toMatchObject({ providerId: pid, aiModelId: model.id, status: 500, target: up.baseUrl, urlHasCredentials: false, errName: "UpstreamError" });
    expect(line?.level).toBe(40);
    expect(line?.obj.body).toBe("Q".repeat(2_048) + "...(truncated)");
    const all = JSON.stringify(lines.map(l => [l.msg, l.obj]));
    expect(all).not.toContain("T".repeat(4));
    expect(all).not.toContain("sk-hidden");
    expect(all).not.toMatch(/bearer/i);
    expect(all).not.toContain("Call the ping tool");
  });

  it("an unreachable endpoint → 502 with the general message and a log line with no status", async () => {
    const { db, check, lines } = await setup();
    const model = await insertModel(db, (await insertProvider(db, { baseUrl: "http://127.0.0.1:1/v1" })).id);
    const res = await check(model.id);
    expect([res.statusCode, res.json()]).toEqual([502, { error: { code: "upstream_error", message: "The AI provider returned an error, or couldn't be reached." } }]);
    const line = lines.find(l => l.msg === "AI chat capability check failed");
    expect(line?.obj).toMatchObject({ status: undefined, body: undefined, target: "http://127.0.0.1:1/v1" });
  });

  it("a key that can't be decrypted → 503, no upstream request, and the provider is marked degraded", async () => {
    const { db, check, runtime } = await setup();
    const up = await startFakeUpstream(pingThenText);
    const pid = randomUUID();
    await insertProvider(db, { id: pid, baseUrl: up.baseUrl, apiKeyEncrypted: encryptApiKey("another-secret-of-32-characters!!", "sk-x", pid) });
    const model = await insertModel(db, pid);
    const res = await check(model.id);
    expect([res.statusCode, res.json()]).toEqual([503, { error: { code: "provider_unavailable", message: "This provider's API key can't be read. Enter the API key again in the admin settings." } }]);
    expect(up.requests).toHaveLength(0);
    expect(runtime.degraded.has(pid)).toBe(true);
  });

  it("the stored fingerprint is of the settings read before the check: an edit made while it runs leaves the result stale", async () => {
    const { db, check, listed, patch } = await setup();
    const other = await startFakeUpstream(pingThenText);
    let pid = "";
    const up = await startFakeUpstream((body, res) => {
      if (!body.tools) { pingThenText(body, res, 0); return; }
      void patch(`/api/admin/ai/providers/${pid}`, { baseUrl: other.baseUrl }).then(r => {
        expect(r.statusCode).toBe(200);
        pingThenText(body, res, 0);
      });
    });
    pid = (await insertProvider(db, { baseUrl: up.baseUrl })).id;
    const model = await insertModel(db, pid);
    expect((await check(model.id)).json()).toMatchObject({ result: "supported" });
    expect((await listed(model.id)).model.toolCheck).toMatchObject({ result: "supported", stale: true });
  });

  it.each([1, 2])("a 400 on request %i → unsupported; only the log gets the body, cut to 2,048 characters, and no log line has the key", async step => {
    const { db, check, lines } = await setup();
    const up = await startFakeUpstream((body, res, n) => {
      if (n === step) { res.writeHead(400); res.end("Q".repeat(2_048) + "T".repeat(952)); return; }
      pingThenText(body, res, 0);
    });
    const pid = randomUUID();
    await insertProvider(db, { id: pid, baseUrl: up.baseUrl, apiKeyEncrypted: encryptApiKey(testConfig.appSecret, "sk-hidden", pid) });
    const model = await insertModel(db, pid);
    const res = await check(model.id);
    expect(res.statusCode).toBe(200);
    expect(res.json()).toMatchObject({ result: "unsupported" });
    expect(res.body).not.toContain("QQQQ");
    expect(up.requests).toHaveLength(step);
    const refused = lines.filter(l => l.msg === "AI chat capability check: the provider refused the request");
    expect(refused).toHaveLength(1);
    expect(refused[0]!.level).toBe(40);
    expect(refused[0]!.obj).toMatchObject({ providerId: pid, aiModelId: model.id, step, status: 400 });
    expect(refused[0]!.obj.body).toBe("Q".repeat(2_048) + "...(truncated)");
    const all = JSON.stringify(lines.map(l => [l.msg, l.obj]));
    expect(all).not.toContain("T".repeat(4));
    expect(all).not.toContain("sk-hidden");
    expect(all).not.toMatch(/bearer/i);
  });

  it("a degraded provider → 503 and no upstream request", async () => {
    const runtime = createAiRuntime();
    const { db, check } = await setup(runtime);
    const up = await startFakeUpstream(pingThenText);
    const provider = await insertProvider(db, { baseUrl: up.baseUrl });
    const model = await insertModel(db, provider.id);
    runtime.degraded.add(provider.id);
    const res = await check(model.id);
    expect([res.statusCode, res.json()]).toEqual([503, { error: { code: "provider_unavailable", message: "This provider's API key can't be read. Enter the API key again in the admin settings." } }]);
    expect(up.requests).toHaveLength(0);
  });

  it("the model list never carries the fingerprint or any ciphertext field", async () => {
    const { db, check, listed } = await setup();
    const up = await startFakeUpstream(pingThenText);
    const pid = randomUUID();
    await insertProvider(db, { id: pid, baseUrl: up.baseUrl, apiKeyEncrypted: encryptApiKey(testConfig.appSecret, "sk-list", pid) });
    const model = await insertModel(db, pid);
    expect((await check(model.id)).statusCode).toBe(200);
    const { raw } = await listed(model.id);
    expect(raw).not.toMatch(/toolCheckFingerprint|tool_check_fingerprint|api_key_encrypted|"ct"|"iv"|"tag"|"keyId"/);
    const [row] = await db.select().from(aiModels).where(eq(aiModels.id, model.id));
    expect(raw).not.toContain(row!.toolCheckFingerprint!);
  });
});
