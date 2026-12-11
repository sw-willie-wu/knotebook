import { and, eq, inArray } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import type { PushLocale } from "@knotebook/shared";
import type { Db } from "../src/db/index.js";
import { insertSession } from "../src/auth/sessions.js";
import { notes, noteShares, notifications, pushSubscriptions, sessions, users } from "../src/db/schema.js";
import { listNotifications } from "../src/notifications/queries.js";
import { createPushService, type PushServiceDeps } from "../src/push/service.js";
import { createPushDeliveryLog, fetchTransport } from "../src/push/transport.js";
import { createViewingRegistry } from "../src/push/viewing.js";
import { loadOrCreateVapidKeys } from "../src/push/vapid.js";
import { actorOf, post, seedAgentToken, seedNamedUser, type NamedUser } from "./comment-helpers.js";
import { seedFolder } from "./folder-helpers.js";
import { cookieOf, seedGroup, seedNote, seedShare } from "./group-helpers.js";
import { buildCollabTestApp, freshDb, testConfig, testSessionId, TEST_SESSION_TTL } from "./helpers.js";
import { decryptPush, newBrowserKeys, startFakePushService, type BrowserKeys, type FakePushService } from "./push-helpers.js";
import { inject } from "./trash-helpers.js";

const sleep = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms));

async function until(check: () => boolean, what: string): Promise<void> {
  const deadline = Date.now() + 8_000;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(25);
  }
}

function serviceFor(db: Db, over: Partial<PushServiceDeps> = {}) {
  const viewing = createViewingRegistry();
  const warns: object[] = [];
  const deliveries = createPushDeliveryLog();
  const push = createPushService({
    db,
    config: testConfig,
    endpointAllowed: () => true,
    viewing,
    transport: fetchTransport,
    log: { warn: obj => warns.push(obj) },
    deliveries,
    ...over,
  });
  return { push, viewing, warns, deliveries };
}

async function subscribe(db: Db, fake: FakePushService, user: { id: string }, name: string, over: { locale?: PushLocale; sessionId?: string; keys?: BrowserKeys } = {}) {
  const keys = over.keys ?? newBrowserKeys();
  const endpoint = fake.endpoint(name);
  await db.insert(pushSubscriptions).values({
    userId: user.id,
    sessionId: over.sessionId ?? testSessionId(user.id),
    endpoint,
    p256dh: keys.p256dh,
    auth: keys.auth,
    locale: over.locale ?? "en",
  });
  return { endpoint, keys };
}

async function scene() {
  const { db } = await freshDb();
  const alice = await seedNamedUser(db, "alice");
  const bob = await seedNamedUser(db, "bob");
  const carol = await seedNamedUser(db, "carol");
  const note = await seedNote(db, { ownerId: alice.id }, { title: "Plan" });
  await seedShare(db, note.id, bob.id, "editor");
  await seedShare(db, note.id, carol.id, "viewer");
  const fake = await startFakePushService();
  const say = (body: string, from: NamedUser = alice) => post(db, { noteId: note.id, actor: actorOf(from), body }).then(out => out.newNotifications);
  return { db, alice, bob, carol, note, fake, say };
}

const requestsTo = (fake: FakePushService, name: string) => fake.requests.filter(r => r.path === `/push/${name}`);

describe("push dispatch", () => {
  it("delivers each new notification once per subscription, encrypted, in the subscription's language", async () => {
    const { db, bob, fake, say } = await scene();
    const { push } = serviceFor(db);
    const second = await insertSession(db, bob.id, TEST_SESSION_TTL);
    const en = await subscribe(db, fake, bob, "en", { locale: "en" });
    const zh = await subscribe(db, fake, bob, "zh", { locale: "zh-TW", sessionId: second });

    await push.dispatch(await say("hello @bob"));

    expect(fake.requests).toHaveLength(2);
    const [row] = (await listNotifications(db, { userId: bob.id, before: null, limit: 10 })).notifications;
    for (const [name, locale, keys] of [["en", "en", en.keys], ["zh", "zh-TW", zh.keys]] as const) {
      const [req] = requestsTo(fake, name);
      const payload = decryptPush(req!.body, keys);
      expect(payload).toMatchObject({ v: 1, locale });
      const { notification } = payload as unknown as { notification: Record<string, unknown> };
      expect(notification).toEqual({ ...row, isNew: false, actor: { ...(row as { actor: object }).actor, avatar: null } });
      expect(req!.headers).toMatchObject({ ttl: "43200", "content-encoding": "aes128gcm" });
      const vapid = await loadOrCreateVapidKeys(db);
      expect(String(req!.headers.authorization)).toMatch(/^vapid t=/);
      expect(String(req!.headers.authorization)).toContain(`k=${vapid.publicKey}`);
    }
  });

  it("one subscription that cannot be encrypted for does not stop the others", async () => {
    const { db, alice, bob, carol, fake, say } = await scene();
    const { push, deliveries, warns } = serviceFor(db);
    await subscribe(db, fake, bob, "bad", { keys: { ...newBrowserKeys(), p256dh: Buffer.alloc(65, 1).toString("base64url") } });
    const good = await subscribe(db, fake, bob, "good");
    const other = await subscribe(db, fake, carol, "carol");

    await push.dispatch(await say("@bob @carol hi", alice));

    expect(requestsTo(fake, "bad")).toHaveLength(0);
    expect(requestsTo(fake, "good")).toHaveLength(1);
    expect(requestsTo(fake, "carol")).toHaveLength(1);
    expect(decryptPush(requestsTo(fake, "good")[0]!.body, good.keys)).toMatchObject({ v: 1 });
    expect(decryptPush(requestsTo(fake, "carol")[0]!.body, other.keys)).toMatchObject({ v: 1 });
    expect(deliveries.list(fake.endpoint("bad")).map(d => d.outcome)).toEqual(["failed"]);
    expect(JSON.stringify(warns)).not.toContain("/push/");
  });

  it("skips agent-addressed notifications unless the recipient opted in", async () => {
    const { db, bob, fake, say } = await scene();
    const { push } = serviceFor(db);
    await seedAgentToken(db, bob.id, { label: "helper" });
    await subscribe(db, fake, bob, "b");

    await push.dispatch(await say("@bob/helper please"));
    expect(fake.requests).toHaveLength(0);
    expect((await listNotifications(db, { userId: bob.id, before: null, limit: 10 })).notifications).toHaveLength(1);

    await db.update(users).set({ pushAgentNotifications: true }).where(eq(users.id, bob.id));
    await push.dispatch(await say("@bob/helper again"));
    expect(fake.requests).toHaveLength(1);
  });

  it("skips subscriptions of expired sessions and disabled accounts", async () => {
    const { db, alice, bob, carol, fake, say } = await scene();
    const { push } = serviceFor(db);
    await subscribe(db, fake, bob, "b");
    await subscribe(db, fake, carol, "c");
    await db.update(sessions).set({ expiresAt: new Date(Date.now() - 1000) }).where(eq(sessions.id, testSessionId(bob.id)));
    await db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, carol.id));

    await push.dispatch(await say("@bob @carol hi", alice));
    expect(fake.requests).toHaveLength(0);
  });

  it.each([404, 410])("deletes the subscription on %i", async status => {
    const { db, bob, fake, say } = await scene();
    const { push, deliveries } = serviceFor(db);
    const { endpoint } = await subscribe(db, fake, bob, "b");
    fake.respondWith(status);

    await push.dispatch(await say("@bob hi"));
    expect(await db.select().from(pushSubscriptions)).toHaveLength(0);
    expect(deliveries.list(endpoint).map(d => d.outcome)).toEqual(["gone"]);
  });

  it("keeps the subscription on other errors and logs neither the endpoint nor the content", async () => {
    const { db, bob, fake, say } = await scene();
    const { push, warns } = serviceFor(db);
    const { endpoint } = await subscribe(db, fake, bob, "b");
    fake.respondWith(500);

    await push.dispatch(await say("@bob secret-comment-text"));
    expect(await db.select().from(pushSubscriptions)).toHaveLength(1);
    expect(warns).toHaveLength(1);
    const logged = JSON.stringify(warns[0]);
    expect(logged).toContain('"status":500');
    expect(logged).not.toContain("/push/");
    expect(logged).not.toContain(endpoint);
    expect(logged).not.toContain("secret-comment-text");
  });

  it("skips endpoints someone is viewing, only for the owner", async () => {
    const { db, alice, bob, carol, fake, say } = await scene();
    const { push, viewing, deliveries } = serviceFor(db);
    const { endpoint } = await subscribe(db, fake, bob, "b");
    const watcher = {};
    viewing.report(watcher, { userId: bob.id, endpoint, viewing: true });

    await push.dispatch(await say("@bob hi"));
    expect(fake.requests).toHaveLength(0);
    expect(deliveries.list(endpoint).map(d => d.outcome)).toEqual(["viewing"]);

    viewing.report(watcher, { userId: carol.id, endpoint, viewing: true });
    await push.dispatch(await say("@bob again", alice));
    expect(fake.requests).toHaveLength(1);
  });

  it("sends a notification the recipient can no longer open with no target", async () => {
    const { db, bob, note, fake, say } = await scene();
    const { push } = serviceFor(db);
    const { keys } = await subscribe(db, fake, bob, "b");
    const created = await say("@bob hi");
    await db.delete(noteShares).where(and(eq(noteShares.noteId, note.id), eq(noteShares.userId, bob.id)));

    await push.dispatch(created);
    const payload = decryptPush(fake.requests[0]!.body, keys) as { notification: { canOpen: boolean; noteId: string | null } };
    expect(payload.notification).toMatchObject({ canOpen: false, noteId: null });
  });

  it("a failing transport never rejects dispatch", async () => {
    const { db, bob, fake, say } = await scene();
    const { push, deliveries } = serviceFor(db, { transport: () => Promise.reject(new Error("boom")) });
    const { endpoint } = await subscribe(db, fake, bob, "b");

    await expect(push.dispatch(await say("@bob hi"))).resolves.toBeUndefined();
    expect(deliveries.list(endpoint).map(d => d.outcome)).toEqual(["failed"]);
  });

  it("notifications deleted before dispatch are not counted", async () => {
    const { db, bob, fake, say } = await scene();
    const { push } = serviceFor(db);
    const { keys } = await subscribe(db, fake, bob, "b");
    const created = [...(await say("@bob one")), ...(await say("@bob two")), ...(await say("@bob three"))];

    await db.delete(notifications).where(inArray(notifications.id, created.slice(0, 2).map(c => c.id)));
    await push.dispatch(created);
    expect(fake.requests).toHaveLength(1);
    expect(decryptPush(fake.requests[0]!.body, keys)).toHaveProperty("notification");

    await db.delete(notifications).where(eq(notifications.id, created[2]!.id));
    await push.dispatch(created);
    expect(fake.requests).toHaveLength(1);
  });

  it("merges the notifications of one dispatch into one summary push per device", async () => {
    const { db, bob, fake, say } = await scene();
    const { push, deliveries } = serviceFor(db);
    const { keys, endpoint } = await subscribe(db, fake, bob, "b", { locale: "zh-TW" });

    await push.dispatch([...(await say("@bob one")), ...(await say("@bob two"))]);
    expect(fake.requests).toHaveLength(1);
    expect(decryptPush(fake.requests[0]!.body, keys)).toEqual({ v: 1, locale: "zh-TW", count: 2 });
    expect(deliveries.list(endpoint)[0]!.notificationIds).toHaveLength(2);
  });

  it("pushes only the dispatched notifications, not older ones of the same recipient", async () => {
    const { db, bob, fake, say } = await scene();
    const { push } = serviceFor(db);
    await subscribe(db, fake, bob, "b");
    await say("@bob older");
    const created = await say("@bob newer");
    await db.delete(notifications).where(eq(notifications.id, created[0]!.id));

    await push.dispatch(created);
    expect(fake.requests).toHaveLength(0);
  });

  it("one write addressed to a person and to their agent pushes only the person's notification", async () => {
    const { db, bob, fake, say } = await scene();
    const { push } = serviceFor(db);
    await seedAgentToken(db, bob.id, { label: "helper" });
    const { keys } = await subscribe(db, fake, bob, "b");

    const created = await say("@bob @bob/helper hi");
    expect(created).toHaveLength(2);
    expect(created.filter(c => c.agentLabel === "helper")).toHaveLength(1);
    await push.dispatch(created);
    expect(fake.requests).toHaveLength(1);
    const payload = decryptPush(fake.requests[0]!.body, keys);
    expect(payload).toHaveProperty("notification.agentLabel", null);
    expect(payload).not.toHaveProperty("count");
  });

  it("separate writes are not merged", async () => {
    const { db, bob, fake, say } = await scene();
    const { push } = serviceFor(db);
    await subscribe(db, fake, bob, "b");

    await push.dispatch(await say("@bob one"));
    await push.dispatch(await say("@bob two"));
    expect(fake.requests).toHaveLength(2);
  });
});

describe("push after a route write", () => {
  it("a comment request does not wait for push", async () => {
    const ctx = await buildCollabTestApp({ push: { transport: () => new Promise(() => {}) } });
    const alice = await seedNamedUser(ctx.db, "alice");
    const bob = await seedNamedUser(ctx.db, "bob");
    const note = await seedNote(ctx.db, { ownerId: alice.id });
    await seedShare(ctx.db, note.id, bob.id, "viewer");
    const fake = await startFakePushService();
    await subscribe(ctx.db, fake, bob, "b");

    const res = await ctx.app.inject({ method: "POST", url: `/api/notes/${note.id}/comments`, cookies: await cookieOf(alice.id), payload: { body: "hi @bob" } });
    expect(res.statusCode, res.body).toBe(201);
  });

  it("delivers a comment mention pushed through the notification hub", async () => {
    const ctx = await buildCollabTestApp({ push: { transport: fetchTransport } });
    const alice = await seedNamedUser(ctx.db, "alice");
    const bob = await seedNamedUser(ctx.db, "bob");
    const note = await seedNote(ctx.db, { ownerId: alice.id });
    await seedShare(ctx.db, note.id, bob.id, "viewer");
    const fake = await startFakePushService();
    const { keys } = await subscribe(ctx.db, fake, bob, "b");

    const res = await ctx.app.inject({ method: "POST", url: `/api/notes/${note.id}/comments`, cookies: await cookieOf(alice.id), payload: { body: "hi @bob" } });
    expect(res.statusCode, res.body).toBe(201);
    await until(() => fake.requests.length === 1, "the push request");
    expect(decryptPush(fake.requests[0]!.body, keys)).toMatchObject({ v: 1, notification: { kind: "mention", excerpt: "hi @bob" } });
  });

  it("one write that notifies a recipient several times sends one summary push per device", async () => {
    const ctx = await buildCollabTestApp({ push: { transport: fetchTransport } });
    const alice = await seedNamedUser(ctx.db, "alice");
    const bob = await seedNamedUser(ctx.db, "bob");
    const carol = await seedNamedUser(ctx.db, "carol");
    const folder = await seedFolder(ctx.db, { personal: alice.id });
    const made = [];
    for (const title of ["a", "b", "c"]) made.push(await seedNote(ctx.db, { ownerId: alice.id }, { title }));
    await ctx.db.update(notes).set({ folderId: folder.id }).where(inArray(notes.id, made.map(n => n.id)));
    for (const n of made) await seedShare(ctx.db, n.id, bob.id, "viewer");
    await seedShare(ctx.db, made[0]!.id, carol.id, "viewer");
    const fake = await startFakePushService();
    const bobPhone = await subscribe(ctx.db, fake, bob, "bob-1");
    await subscribe(ctx.db, fake, bob, "bob-2", { locale: "zh-TW", sessionId: await insertSession(ctx.db, bob.id, TEST_SESSION_TTL) });
    const carolPhone = await subscribe(ctx.db, fake, carol, "carol-1");

    const res = await inject(ctx.app, "DELETE", `/api/folders/${folder.id}`, alice.id);
    expect(res.statusCode, res.body).toBe(200);
    await until(() => fake.requests.length >= 3, "three push requests");
    await sleep(300);

    expect(fake.requests).toHaveLength(3);
    expect(decryptPush(requestsTo(fake, "bob-1")[0]!.body, bobPhone.keys)).toEqual({ v: 1, locale: "en", count: 3 });
    expect(decryptPush(requestsTo(fake, "carol-1")[0]!.body, carolPhone.keys)).toMatchObject({ notification: { kind: "note_access_removed" } });
    expect(ctx.push!.deliveries!.list(bobPhone.endpoint)[0]!.notificationIds).toHaveLength(3);
  });
});

describe("push after a move into a group", () => {
  it("does not push a notification the move cleared, only the access removal it created", async () => {
    const ctx = await buildCollabTestApp({ push: { transport: fetchTransport } });
    const alice = await seedNamedUser(ctx.db, "alice");
    const bob = await seedNamedUser(ctx.db, "bob");
    const note = await seedNote(ctx.db, { ownerId: alice.id });
    await seedShare(ctx.db, note.id, bob.id, "viewer");
    const group = await seedGroup(ctx.db, "Garden", [{ userId: alice.id, role: "admin" }]);
    const fake = await startFakePushService();
    const { keys } = await subscribe(ctx.db, fake, bob, "b");
    const mention = await post(ctx.db, { noteId: note.id, actor: actorOf(alice), body: "hi @bob" }).then(out => out.newNotifications);
    expect(mention).toHaveLength(1);

    const res = await inject(ctx.app, "POST", `/api/notes/${note.id}/move`, alice.id, { groupId: group.id });
    expect(res.statusCode, res.body).toBe(200);
    await until(() => fake.requests.length === 1, "the access-removed push");
    await ctx.push!.dispatch(mention);
    await sleep(300);

    expect(fake.requests).toHaveLength(1);
    expect(decryptPush(fake.requests[0]!.body, keys)).toMatchObject({ notification: { kind: "note_access_removed" } });
  });
});

describe("GET /api/admin/test/push-deliveries", () => {
  it("rejects a non-admin and lists the log for an admin", async () => {
    const ctx = await buildCollabTestApp({ config: { ...testConfig, testHooks: true }, push: {} });
    const { db } = ctx;
    const admin = await seedNamedUser(db, "root", { isAdmin: true });
    const alice = await seedNamedUser(db, "alice");
    const bob = await seedNamedUser(db, "bob");
    const note = await seedNote(db, { ownerId: alice.id });
    await seedShare(db, note.id, bob.id, "viewer");
    const fake = await startFakePushService();
    const { endpoint } = await subscribe(db, fake, bob, "b");
    const created = (await post(db, { noteId: note.id, actor: actorOf(alice), body: "@bob hi" })).newNotifications;
    await ctx.push!.dispatch(created);
    const url = `/api/admin/test/push-deliveries?endpoint=${encodeURIComponent(endpoint)}`;

    const denied = await ctx.app.inject({ method: "GET", url, cookies: await cookieOf(alice.id) });
    expect(denied.statusCode).toBe(403);

    const ok = await ctx.app.inject({ method: "GET", url, cookies: await cookieOf(admin.id) });
    expect(ok.statusCode, ok.body).toBe(200);
    expect(ok.json()).toEqual({ deliveries: [{ endpoint, notificationIds: [created[0]!.id], outcome: "sent" }] });
  });
});
