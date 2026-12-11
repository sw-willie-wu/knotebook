import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { SESSION_COOKIE, type PushSubscriptionInput } from "@knotebook/shared";
import { describe, expect, it } from "vitest";
import { signSession } from "../src/auth/session.js";
import { insertSession } from "../src/auth/sessions.js";
import { sessions } from "../src/db/schema.js";
import { isAllowedPushEndpoint } from "../src/push/endpoint.js";
import { loadOrCreateVapidKeys } from "../src/push/vapid.js";
import { seedNamedUser } from "./comment-helpers.js";
import { bearer, seedTokenForUser } from "./editing-helpers.js";
import { buildTestApp, testConfig, testSessionId, TEST_SESSION_TTL } from "./helpers.js";
import { cookieOf } from "./group-helpers.js";

const P256DH = Buffer.alloc(65, 4).toString("base64url");
const AUTH = Buffer.alloc(16, 7).toString("base64url");
const endpointOf = (n: number | string) => `https://fcm.googleapis.com/fcm/send/${n}`;

const sub = (endpoint: string, over: Partial<PushSubscriptionInput> = {}): PushSubscriptionInput => ({
  endpoint,
  keys: { p256dh: P256DH, auth: AUTH },
  locale: "en",
  enabled: true,
  ...over,
});

async function scene(pushOpts: Parameters<typeof buildTestApp>[0] = { push: {} }) {
  const { app, db } = await buildTestApp(pushOpts);
  const alice = await seedNamedUser(db, "alice");
  const bob = await seedNamedUser(db, "bob");
  const put = async (app2: FastifyInstance, cookies: Record<string, string>, body: unknown) =>
    app2.inject({ method: "PUT", url: "/api/push/subscription", cookies, payload: body as Record<string, unknown> });
  return { app, db, alice, bob, put };
}

const rows = (db: Awaited<ReturnType<typeof scene>>["db"]) => db.query.pushSubscriptions.findMany();

describe("PUT /api/push/subscription", () => {
  it("binds the endpoint to the caller's session when enabled", async () => {
    const { app, db, alice, put } = await scene();
    const res = await put(app, await cookieOf(alice.id), sub(endpointOf("a"), { locale: "zh-TW" }));
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ bound: true });
    const list = await rows(db);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ userId: alice.id, sessionId: testSessionId(alice.id), locale: "zh-TW", endpoint: endpointOf("a"), p256dh: P256DH, auth: AUTH });
  });

  it("another user's sync deletes the old owner's row even when not enabled", async () => {
    const { app, db, alice, bob, put } = await scene();
    await put(app, await cookieOf(alice.id), sub(endpointOf("a")));
    const res = await put(app, await cookieOf(bob.id), { endpoint: endpointOf("a"), locale: "en", enabled: false });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ bound: false });
    expect(await rows(db)).toHaveLength(0);
  });

  it("another user's enabled sync rebinds the endpoint", async () => {
    const { app, db, alice, bob, put } = await scene();
    await put(app, await cookieOf(alice.id), sub(endpointOf("a")));
    const res = await put(app, await cookieOf(bob.id), sub(endpointOf("a"), { locale: "zh-TW" }));
    expect(res.statusCode, res.body).toBe(200);
    const list = await rows(db);
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ userId: bob.id, sessionId: testSessionId(bob.id), locale: "zh-TW" });
  });

  it("a new session of the same user rebinds on the next sync", async () => {
    const { app, db, alice, put } = await scene();
    await put(app, await cookieOf(alice.id), sub(endpointOf("a")));
    const newSid = await insertSession(db, alice.id, TEST_SESSION_TTL);
    const jwt = await signTestSessionWithSid(alice.id, newSid);
    const res = await put(app, { [SESSION_COOKIE]: jwt }, sub(endpointOf("a")));
    expect(res.statusCode, res.body).toBe(200);
    const list = await rows(db);
    expect(list).toHaveLength(1);
    expect(list[0]!.sessionId).toBe(newSid);
  });

  it("logging out deletes the session's subscriptions", async () => {
    const { app, db, alice, put } = await scene();
    const cookies = await cookieOf(alice.id);
    await put(app, cookies, sub(endpointOf("a")));
    expect(await rows(db)).toHaveLength(1);
    const out = await app.inject({ method: "POST", url: "/api/auth/logout", cookies });
    expect(out.statusCode).toBe(204);
    expect(await rows(db)).toHaveLength(0);
  });

  it("disabled sync by the owner deletes the row", async () => {
    const { app, db, alice, put } = await scene();
    const cookies = await cookieOf(alice.id);
    await put(app, cookies, sub(endpointOf("a")));
    const res = await put(app, cookies, { endpoint: endpointOf("a"), locale: "en", enabled: false });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ bound: false });
    expect(await rows(db)).toHaveLength(0);
  });

  it("rejects endpoints outside the push services", async () => {
    const { app, db, alice, put } = await scene({ push: { endpointAllowed: isAllowedPushEndpoint } });
    const res = await put(app, await cookieOf(alice.id), sub("https://notes.example.test/x"));
    expect(res.statusCode).toBe(400);
    expect((res.json() as { error: { code: string } }).error.code).toBe("bad_request");
    expect(await rows(db)).toHaveLength(0);
  });

  it("answers 401 when the session row is deleted after the gate cached it, before the subscription is stored", async () => {
    const { app, db, alice, put } = await scene();
    const sid = await insertSession(db, alice.id, TEST_SESSION_TTL);
    const cookies = { [SESSION_COOKIE]: await signTestSessionWithSid(alice.id, sid) };
    expect((await put(app, cookies, sub(endpointOf("warm")))).statusCode).toBe(200);
    await db.delete(sessions).where(eq(sessions.id, sid));
    // A gate that no longer serves the cached row would also answer 401, without reaching the foreign-key branch.
    expect((await app.inject({ method: "GET", url: "/api/push/settings", cookies })).statusCode).toBe(200);
    const res = await put(app, cookies, sub(endpointOf("a")));
    expect(res.statusCode, res.body).toBe(401);
    expect((res.json() as { error: { code: string } }).error.code).toBe("unauthorized");
    expect(await rows(db)).toHaveLength(0);
  });

  it("keeps at most twenty subscriptions per user, dropping the oldest", async () => {
    const { app, db, alice, put } = await scene();
    const cookies = await cookieOf(alice.id);
    for (let i = 1; i <= 21; i++) {
      const res = await put(app, cookies, sub(endpointOf(i)));
      expect(res.statusCode, res.body).toBe(200);
    }
    const list = await rows(db);
    expect(list).toHaveLength(20);
    expect(list.map(r => r.endpoint)).not.toContain(endpointOf(1));
    expect(list.map(r => r.endpoint)).toContain(endpointOf(21));
  });

  it("a bearer token cannot sync", async () => {
    const { app, db, alice } = await scene();
    const { token } = await seedTokenForUser(db, alice.id, "notes:read notes:write");
    const res = await app.inject({ method: "PUT", url: "/api/push/subscription", headers: bearer(token), payload: sub(endpointOf("a")) as unknown as Record<string, unknown> });
    expect(res.statusCode).toBe(401);
    expect(await rows(db)).toHaveLength(0);
  });

  it("rejects malformed bodies", async () => {
    const { app, alice, put } = await scene();
    const cookies = await cookieOf(alice.id);
    const bad: unknown[] = [
      { endpoint: endpointOf("a"), locale: "en", enabled: true },
      { ...sub(endpointOf("a")), keys: { p256dh: Buffer.alloc(64).toString("base64url"), auth: AUTH } },
      { ...sub(endpointOf("a")), keys: { p256dh: P256DH, auth: Buffer.alloc(15).toString("base64url") } },
      { ...sub(endpointOf("a")), locale: "fr" },
      { ...sub(endpointOf("a")), extra: 1 },
      {},
    ];
    for (const body of bad) {
      const res = await put(app, cookies, body);
      expect(res.statusCode, JSON.stringify(body)).toBe(400);
      expect((res.json() as { error: { code: string } }).error.code).toBe("invalid_body");
    }
  });

  it("answers 404 not_found without a push service", async () => {
    const { app, alice, put } = await scene({});
    const res = await put(app, await cookieOf(alice.id), sub(endpointOf("a")));
    expect(res.statusCode).toBe(404);
    expect((res.json() as { error: { code: string } }).error.code).toBe("not_found");
  });

  it("answers 401 for a cookie whose session row is gone", async () => {
    const { app, db, alice, put } = await scene();
    const sid = await insertSession(db, alice.id, TEST_SESSION_TTL);
    const jwt = await signTestSessionWithSid(alice.id, sid);
    await db.delete(sessions).where(eq(sessions.id, sid));
    const res = await put(app, { [SESSION_COOKIE]: jwt }, sub(endpointOf("a")));
    expect(res.statusCode).toBe(401);
  });
});

describe("push settings", () => {
  it("settings report unavailable without a push service and never create keys", async () => {
    const { app, db, alice, put } = await scene({});
    const cookies = await cookieOf(alice.id);
    const res = await app.inject({ method: "GET", url: "/api/push/settings", cookies });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ available: false, publicKey: null, agentNotifications: false });
    expect(await db.query.pushVapidKeys.findMany()).toHaveLength(0);
    expect((await put(app, cookies, sub(endpointOf("a")))).statusCode).toBe(404);
    expect(await db.query.pushVapidKeys.findMany()).toHaveLength(0);
  });

  it("agent notifications setting round-trips", async () => {
    const { app, alice } = await scene();
    const cookies = await cookieOf(alice.id);
    const patch = await app.inject({ method: "PATCH", url: "/api/push/settings", cookies, payload: { agentNotifications: true } });
    expect(patch.statusCode, patch.body).toBe(200);
    expect(patch.json()).toMatchObject({ available: true, agentNotifications: true });
    const get = await app.inject({ method: "GET", url: "/api/push/settings", cookies });
    expect((get.json() as { agentNotifications: boolean }).agentNotifications).toBe(true);
    const off = await app.inject({ method: "PATCH", url: "/api/push/settings", cookies, payload: { agentNotifications: false } });
    expect((off.json() as { agentNotifications: boolean }).agentNotifications).toBe(false);
    for (const payload of [{}, { agentNotifications: "yes" }, { agentNotifications: true, extra: 1 }]) {
      const bad = await app.inject({ method: "PATCH", url: "/api/push/settings", cookies, payload });
      expect(bad.statusCode, JSON.stringify(payload)).toBe(400);
      expect((bad.json() as { error: { code: string } }).error.code).toBe("invalid_body");
    }
  });

  it("settings return the VAPID public key and the key pair is created once", async () => {
    const { app, db, alice } = await scene();
    const cookies = await cookieOf(alice.id);
    const first = await app.inject({ method: "GET", url: "/api/push/settings", cookies });
    const second = await app.inject({ method: "GET", url: "/api/push/settings", cookies });
    const keys = await loadOrCreateVapidKeys(db);
    expect(first.json()).toEqual({ available: true, publicKey: keys.publicKey, agentNotifications: false });
    expect(second.json()).toEqual(first.json());
    expect(await db.query.pushVapidKeys.findMany()).toHaveLength(1);
  });

  it("settings require a session, not a bearer token", async () => {
    const { app, db, alice } = await scene();
    const { token } = await seedTokenForUser(db, alice.id, "notes:read notes:write");
    for (const method of ["GET", "PATCH"] as const) {
      expect((await app.inject({ method, url: "/api/push/settings", ...(method === "PATCH" ? { payload: { agentNotifications: true } } : {}) })).statusCode).toBe(401);
      expect((await app.inject({ method, url: "/api/push/settings", headers: bearer(token), ...(method === "PATCH" ? { payload: { agentNotifications: true } } : {}) })).statusCode).toBe(401);
    }
  });
});

const signTestSessionWithSid = (userId: string, sid: string): Promise<string> =>
  signSession(testConfig.appSecret, { userId, tv: 0, sid }, TEST_SESSION_TTL);
