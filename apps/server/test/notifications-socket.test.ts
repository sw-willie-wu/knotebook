import http from "node:http";
import type { AddressInfo } from "node:net";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import WebSocket from "ws";
import { NOTIFICATIONS_CLOSE_TOO_MANY, NOTIFICATIONS_CLOSE_UNAUTHORIZED, NOTIFICATIONS_SOCKET_PATH, PUSH_ENDPOINT_MAX_LENGTH } from "@knotebook/shared";
import { apiTokens, pushSubscriptions, sessions, uploads, users } from "../src/db/schema.js";
import type { CreatedNotification, PushSink } from "../src/notifications/created.js";
import { createNotificationHub, NOTIFICATION_MAX_PAYLOAD_BYTES, NOTIFICATION_SOCKETS_PER_USER } from "../src/notifications/hub.js";
import { createPushDeliveryLog } from "../src/push/transport.js";
import { createViewingRegistry } from "../src/push/viewing.js";
import { newBrowserKeys } from "./push-helpers.js";
import { seedTokenForUser } from "./editing-helpers.js";
import { seedGroup, sleep } from "./group-helpers.js";
import { buildCollabTestApp, signTestSession, testConfig, type CollabTestCtx } from "./helpers.js";
import { mcpPost, rpc } from "./mcp-helpers.js";

const PASSWORD = "correct-horse-battery";

interface Client {
  ws: WebSocket;
  /** Everything except the one-time `ready`. */
  messages: string[];
  /** Every message, `ready` included. */
  raw: string[];
  closed: Promise<{ code: number }>;
  /** Resolves once the upgrade was refused with an HTTP status instead. */
  refused: Promise<number>;
  opened: Promise<void>;
  /** The hub sends to a socket only from here on: it registers the socket after `opened`, once the session has been looked up. */
  ready: Promise<void>;
}

const isReady = (m: string): boolean => (JSON.parse(m) as { type: string }).type === "ready";

function readyOf(ws: WebSocket): Promise<void> {
  const ready = new Promise<void>((resolve, reject) => {
    ws.on("message", data => {
      if (isReady(data.toString())) resolve();
    });
    ws.on("close", code => reject(new Error(`the socket closed with ${code} before it was ready`)));
    ws.on("unexpected-response", (_req, res) => reject(new Error(`the upgrade was refused with ${res.statusCode}`)));
  });
  // Tests of a refused socket never wait for this one.
  ready.catch(() => {});
  return ready;
}

function connect(ctx: CollabTestCtx, headers: { origin?: string; cookie?: string }): Client {
  const url = ctx.baseUrl.replace("http", "ws") + NOTIFICATIONS_SOCKET_PATH;
  const ws = new WebSocket(url, { headers });
  const messages: string[] = [];
  const raw: string[] = [];
  ws.on("message", data => {
    raw.push(data.toString());
    if (!isReady(data.toString())) messages.push(data.toString());
  });
  const refused = new Promise<number>(resolve => ws.on("unexpected-response", (_req, res) => resolve(res.statusCode ?? 0)));
  const closed = new Promise<{ code: number }>(resolve => ws.on("close", code => resolve({ code })));
  const opened = new Promise<void>(resolve => ws.on("open", () => resolve()));
  const ready = readyOf(ws);
  ws.on("error", () => {});
  return { ws, messages, raw, closed, refused, opened, ready };
}

async function until(check: () => boolean, what: string, ms = 5_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${what}`);
    await sleep(20);
  }
}

/** Deletes the rows without going through logout, so only the hub's own periodic check can notice. */
async function dropSessions(ctx: CollabTestCtx, userId: string): Promise<void> {
  const rows = await ctx.db.delete(sessions).where(eq(sessions.userId, userId)).returning({ id: sessions.id });
  for (const row of rows) ctx.gate.invalidateSession(row.id);
}

async function setup(opts: Parameters<typeof buildCollabTestApp>[0] = {}) {
  const ctx = await buildCollabTestApp(opts);
  const alice = await ctx.createUser({ email: "alice@example.com", password: PASSWORD });
  const bob = await ctx.createUser({ email: "bob@example.com", password: PASSWORD });
  await ctx.db.update(users).set({ handle: "alice" }).where(eq(users.id, alice.id));
  await ctx.db.update(users).set({ handle: "bob" }).where(eq(users.id, bob.id));
  const note = await ctx.createNote(alice.id);
  await ctx.share(note.id, bob.id, "editor");
  const aliceSession = await ctx.loginAs("alice@example.com", PASSWORD);
  const bobSession = await ctx.loginAs("bob@example.com", PASSWORD);
  return { ctx, alice, bob, note, aliceSession, bobSession };
}

describe("notifications socket: connect", () => {
  it("accepts a logged-in user whose Origin is the app's address, and closes 4401 without a session", async () => {
    const { ctx, bobSession } = await setup();
    const good = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    await good.ready;
    expect(good.ws.readyState).toBe(WebSocket.OPEN);

    const anonymous = connect(ctx, { origin: ctx.baseUrl });
    expect((await anonymous.closed).code).toBe(NOTIFICATIONS_CLOSE_UNAUTHORIZED);

    const forged = connect(ctx, { origin: ctx.baseUrl, cookie: "knotebook_session=not-a-jwt" });
    expect((await forged.closed).code).toBe(NOTIFICATIONS_CLOSE_UNAUTHORIZED);
  });

  it("refuses a missing, foreign or unparseable Origin before upgrading", async () => {
    const { ctx, bobSession } = await setup();
    for (const origin of [undefined, "http://evil.example", "null", "not a url", `http://127.0.0.1:${Number(new URL(ctx.baseUrl).port) + 1}`]) {
      const c = connect(ctx, { ...(origin === undefined ? {} : { origin }), cookie: bobSession.cookie });
      expect(await c.refused, String(origin)).toBe(403);
    }
  });

  it("accepts the PUBLIC_URL host as Origin even though the raw Host differs, and the raw Host as Origin", async () => {
    const { ctx, bobSession } = await setup();
    // The test config's public address is not the listening address, so this is the reverse-proxy shape.
    const viaPublic = connect(ctx, { origin: testConfig.publicUrl.origin, cookie: bobSession.cookie });
    await viaPublic.ready;
    const viaHost = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    await viaHost.ready;
    expect(viaPublic.ws.readyState).toBe(WebSocket.OPEN);
    expect(viaHost.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("closes 4429 over the per-user cap and leaves the existing sockets alone", async () => {
    const { ctx, bobSession, aliceSession } = await setup();
    const open: Client[] = [];
    for (let i = 0; i < NOTIFICATION_SOCKETS_PER_USER; i += 1) {
      const c = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
      await c.ready;
      open.push(c);
    }
    // The cap is per user: another user still gets in.
    const other = connect(ctx, { origin: ctx.baseUrl, cookie: aliceSession.cookie });
    await other.ready;

    const extra = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    expect((await extra.closed).code).toBe(NOTIFICATIONS_CLOSE_TOO_MANY);
    await sleep(200);
    expect(open.every(c => c.ws.readyState === WebSocket.OPEN)).toBe(true);
    expect(other.ws.readyState).toBe(WebSocket.OPEN);

    // A freed slot is reusable.
    open[0]!.ws.close();
    await open[0]!.closed;
    const again = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    await again.ready;
    expect(again.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("closes a socket that sends more than the payload limit", async () => {
    const { ctx, bobSession } = await setup();
    const c = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    await c.opened;
    c.ws.send("x".repeat(NOTIFICATION_MAX_PAYLOAD_BYTES + 1));
    expect((await c.closed).code).toBe(1009);
  });

  it("leaves /collab working", async () => {
    const { ctx, bobSession, note } = await setup();
    const sock = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    await sock.opened;
    const client = await bobSession.connect(note.id);
    expect(client.provider.synced).toBe(true);
  });
});

describe("notifications socket: ready and focus reports", () => {
  const focus = (endpoint: string | null, viewing: boolean) => JSON.stringify({ type: "focus", endpoint, viewing });
  const EP = "https://push.example/ep-1";

  it("sends ready once the socket is authenticated, and never to a refused one", async () => {
    const { ctx, bobSession } = await setup();
    const good = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    await until(() => good.raw.length === 1, "ready");
    expect(JSON.parse(good.raw[0]!)).toEqual({ type: "ready" });
    await sleep(150);
    expect(good.raw).toHaveLength(1);

    const anonymous = connect(ctx, { origin: ctx.baseUrl });
    expect((await anonymous.closed).code).toBe(NOTIFICATIONS_CLOSE_UNAUTHORIZED);
    expect(anonymous.raw).toEqual([]);
  });

  it("records focus reports under the socket's own user", async () => {
    const { ctx, alice, bob, aliceSession, bobSession } = await setup({ push: {} });
    const viewing = ctx.viewing!;
    const forAlice = connect(ctx, { origin: ctx.baseUrl, cookie: aliceSession.cookie });
    const forBob = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    await until(() => forAlice.raw.length === 1 && forBob.raw.length === 1, "ready");

    forAlice.ws.send(focus(EP, true));
    await until(() => viewing.isViewing(EP, alice.id), "alice's report");
    expect(viewing.isViewing(EP, bob.id)).toBe(false);
    forBob.ws.send(focus(EP, true));
    await until(() => viewing.isViewing(EP, bob.id), "bob's report");
    forAlice.ws.send(focus(EP, false));
    await until(() => !viewing.isViewing(EP, alice.id), "alice stops viewing");
    expect(viewing.isViewing(EP, bob.id)).toBe(true);
  });

  it("two tabs on one endpoint: one watching is enough, and it stops counting when that tab closes", async () => {
    const { ctx, alice, aliceSession } = await setup({ push: {} });
    const viewing = ctx.viewing!;
    const watching = connect(ctx, { origin: ctx.baseUrl, cookie: aliceSession.cookie });
    const background = connect(ctx, { origin: ctx.baseUrl, cookie: aliceSession.cookie });
    await until(() => watching.raw.length === 1 && background.raw.length === 1, "ready");
    watching.ws.send(focus(EP, true));
    background.ws.send(focus(EP, false));
    await until(() => viewing.isViewing(EP, alice.id), "the watching tab");
    await sleep(100);
    expect(viewing.isViewing(EP, alice.id)).toBe(true);
    watching.ws.close();
    await watching.closed;
    await until(() => !viewing.isViewing(EP, alice.id), "the watching tab to drop");
  });

  it("a report that is not repeated expires", async () => {
    const viewing = createViewingRegistry({ ttlMs: 200 });
    const { ctx, alice, aliceSession } = await setup({ push: { viewing }, notificationHub: { viewing } });
    const c = connect(ctx, { origin: ctx.baseUrl, cookie: aliceSession.cookie });
    await until(() => c.raw.length === 1, "ready");
    c.ws.send(focus(EP, true));
    await until(() => viewing.isViewing(EP, alice.id), "the report");
    await sleep(300);
    expect(viewing.isViewing(EP, alice.id)).toBe(false);
  });

  it("ignores malformed reports and keeps the socket open", async () => {
    const { ctx, alice, aliceSession } = await setup({ push: {} });
    const viewing = ctx.viewing!;
    const c = connect(ctx, { origin: ctx.baseUrl, cookie: aliceSession.cookie });
    await until(() => c.raw.length === 1, "ready");
    const tooLong = `https://push.example/${"a".repeat(PUSH_ENDPOINT_MAX_LENGTH)}`;
    for (const bad of ["not json", JSON.stringify({ type: "focus" }), JSON.stringify({ type: "focus", endpoint: 5, viewing: true }), focus(tooLong, true)]) c.ws.send(bad);
    await sleep(300);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
    expect(viewing.isViewing(tooLong, alice.id)).toBe(false);
    expect(viewing.isViewing(EP, alice.id)).toBe(false);

    const exact = `https://push.example/${"a".repeat(PUSH_ENDPOINT_MAX_LENGTH - "https://push.example/".length)}`;
    expect(exact).toHaveLength(PUSH_ENDPOINT_MAX_LENGTH);
    c.ws.send(focus(exact, true));
    await until(() => viewing.isViewing(exact, alice.id), "the report at the limit");
  });

  it("suppresses push for the tab that is watching", async () => {
    const sent: string[] = [];
    const { ctx, bob, aliceSession, bobSession, note } = await setup({
      push: { transport: async req => (sent.push(req.endpoint), { status: 201 }), deliveries: createPushDeliveryLog() },
    });
    const keys = newBrowserKeys();
    const [session] = await ctx.db.select({ id: sessions.id }).from(sessions).where(eq(sessions.userId, bob.id));
    await ctx.db.insert(pushSubscriptions).values({ userId: bob.id, sessionId: session!.id, endpoint: EP, p256dh: keys.p256dh, auth: keys.auth, locale: "en" });
    const comment = () => aliceSession.fetch(`/api/notes/${note.id}/comments`, { method: "POST", body: JSON.stringify({ body: "hi @bob" }) });

    const watching = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    await until(() => watching.raw.length === 1, "ready");
    watching.ws.send(focus(EP, true));
    await until(() => ctx.viewing!.isViewing(EP, bob.id), "the report");
    expect((await comment()).status).toBe(201);
    await until(() => ctx.push!.deliveries!.list(EP).length === 1, "the delivery record");
    expect(ctx.push!.deliveries!.list(EP).map(d => d.outcome)).toEqual(["viewing"]);
    expect(sent).toEqual([]);

    watching.ws.close();
    await watching.closed;
    await until(() => !ctx.viewing!.isViewing(EP, bob.id), "the tab to drop");
    expect((await comment()).status).toBe(201);
    await until(() => sent.length === 1, "the push request");
    expect(sent).toEqual([EP]);
  });
});

describe("notifications socket: session loss", () => {
  it("closes 4401 right after logout, leaving the same user's other session connected", async () => {
    const { ctx, bobSession } = await setup();
    const second = await ctx.loginAs("bob@example.com", PASSWORD);
    const first = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    const other = connect(ctx, { origin: ctx.baseUrl, cookie: second.cookie });
    await first.ready;
    await other.ready;

    expect((await bobSession.fetch("/api/auth/logout", { method: "POST" })).status).toBe(204);
    expect((await first.closed).code).toBe(NOTIFICATIONS_CLOSE_UNAUTHORIZED);
    expect(other.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("closes 4401 right after an admin disables the user, leaving other users connected", async () => {
    const { ctx, bob, bobSession, aliceSession } = await setup();
    await ctx.createUser({ email: "carol@example.com", password: PASSWORD, isAdmin: true });
    const carolSession = await ctx.loginAs("carol@example.com", PASSWORD);
    const forBob = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    const forAlice = connect(ctx, { origin: ctx.baseUrl, cookie: aliceSession.cookie });
    await forBob.ready;
    await forAlice.ready;

    expect((await carolSession.fetch(`/api/admin/users/${bob.id}/disable`, { method: "POST" })).status).toBe(204);
    expect((await forBob.closed).code).toBe(NOTIFICATIONS_CLOSE_UNAUTHORIZED);
    expect(forAlice.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("closes 4401 at the next ping when the session is gone without any hook firing", async () => {
    const { ctx, bob, bobSession } = await setup({ notificationHub: { pingIntervalMs: 100 } });
    const c = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    await c.opened;
    await sleep(250);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);

    // Pings keep a healthy socket open (the client answers with pongs on its own).
    await sleep(300);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);

    await dropSessions(ctx, bob.id);
    expect((await c.closed).code).toBe(NOTIFICATIONS_CLOSE_UNAUTHORIZED);
  });

  it("does not close sockets when the gate throws", async () => {
    const { ctx, bobSession } = await setup({ notificationHub: { pingIntervalMs: 100 } });
    const c = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    await c.ready;
    ctx.breakGate(new Error("db down"));
    await sleep(500);
    expect(c.ws.readyState).toBe(WebSocket.OPEN);
  });

  it("closes 4401 when the session row is gone by the time the upgrade is authenticated", async () => {
    const { ctx, bob } = await setup();
    const token = await signTestSession({ userId: bob.id, tv: 0 });
    await dropSessions(ctx, bob.id);
    const c = connect(ctx, { origin: ctx.baseUrl, cookie: `knotebook_session=${token}` });
    expect((await c.closed).code).toBe(NOTIFICATIONS_CLOSE_UNAUTHORIZED);
  });
});

describe("notifications socket: delivery", () => {
  it("tells a mentioned user over the socket after a comment posted over REST, and nobody else", async () => {
    const { ctx, note, aliceSession, bobSession } = await setup();
    const forBob = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    const forAlice = connect(ctx, { origin: ctx.baseUrl, cookie: aliceSession.cookie });
    await forBob.ready;
    await forAlice.ready;

    const res = await aliceSession.fetch(`/api/notes/${note.id}/comments`, { method: "POST", body: JSON.stringify({ body: "hello @bob" }) });
    expect(res.status).toBe(201);
    await until(() => forBob.messages.length === 1, "bob's message");
    expect(JSON.parse(forBob.messages[0]!)).toEqual({ type: "notification" });
    await sleep(200);
    expect(forAlice.messages).toEqual([]);

    // Editing in a second mention notifies only the person not yet notified.
    const comment = (await res.json()) as { id: string };
    const carol = await ctx.createUser({ email: "carol@example.com", password: PASSWORD });
    await ctx.db.update(users).set({ handle: "carol" }).where(eq(users.id, carol.id));
    await ctx.share(note.id, carol.id, "viewer");
    const carolSession = await ctx.loginAs("carol@example.com", PASSWORD);
    const forCarol = connect(ctx, { origin: ctx.baseUrl, cookie: carolSession.cookie });
    await forCarol.ready;
    expect((await aliceSession.fetch(`/api/comments/${comment.id}`, { method: "PATCH", body: JSON.stringify({ body: "hello @bob and @carol" }) })).status).toBe(200);
    await until(() => forCarol.messages.length === 1, "carol's message");
    await sleep(200);
    expect(forBob.messages).toHaveLength(1);
  });

  it("sends nothing for a comment that mentions no one", async () => {
    const { ctx, note, aliceSession, bobSession } = await setup();
    const forBob = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    await forBob.ready;
    expect((await aliceSession.fetch(`/api/notes/${note.id}/comments`, { method: "POST", body: JSON.stringify({ body: "no mention" }) })).status).toBe(201);
    await sleep(300);
    expect(forBob.messages).toEqual([]);
  });

  it("tells a mentioned user after a comment posted over MCP", async () => {
    const { ctx, alice, note, bobSession } = await setup();
    const { token, tokenId } = await seedTokenForUser(ctx.db, alice.id, "notes:read notes:write", "agent");
    await ctx.db.update(apiTokens).set({ agentLabel: "claude" }).where(eq(apiTokens.id, tokenId));
    const forBob = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    await forBob.ready;

    const res = await mcpPost(ctx.app, rpc("tools/call", { name: "post_comment", arguments: { note_id: note.id, body: "ping @bob" } }), { token });
    expect(res.statusCode, res.body).toBe(200);
    await until(() => forBob.messages.length === 1, "bob's message");
    expect(JSON.parse(forBob.messages[0]!)).toEqual({ type: "notification" });
  });
});

describe("notifications socket: upload finished", () => {
  it("tells every open tab of the uploader once, and nobody else; a repeated report sends nothing", async () => {
    const { ctx, alice, note, aliceSession, bobSession } = await setup();
    const [upload] = await ctx.db.insert(uploads).values({ noteId: note.id, uploaderId: alice.id, mime: "video/mp4", size: 10, fileName: "clip.mp4" }).returning({ id: uploads.id });
    const tabOne = connect(ctx, { origin: ctx.baseUrl, cookie: aliceSession.cookie });
    const tabTwo = connect(ctx, { origin: ctx.baseUrl, cookie: aliceSession.cookie });
    const forBob = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    await Promise.all([tabOne.ready, tabTwo.ready, forBob.ready]);

    const res = await aliceSession.fetch(`/api/uploads/${upload!.id}/finished`, { method: "POST", body: JSON.stringify({ blockId: "v1" }) });
    expect(res.status).toBe(204);
    await until(() => tabOne.messages.length === 1 && tabTwo.messages.length === 1, "both of alice's tabs");
    expect(JSON.parse(tabTwo.messages[0]!)).toEqual({ type: "notification" });

    expect((await aliceSession.fetch(`/api/uploads/${upload!.id}/finished`, { method: "POST", body: JSON.stringify({ blockId: "v1" }) })).status).toBe(204);
    await sleep(300);
    expect(tabOne.messages).toHaveLength(1);
    expect(forBob.messages).toEqual([]);
  });
});

describe("notifications socket: history-clearing move", () => {
  it("tells the user whose notification the move deleted, and only when the history is cleared", async () => {
    for (const keepHistory of [false, true]) {
      const { ctx, alice, bob, note, aliceSession, bobSession } = await setup();
      const group = await seedGroup(ctx.db, "Garden", [{ userId: alice.id, role: "admin" }, { userId: bob.id, role: "member" }]);
      expect((await aliceSession.fetch(`/api/notes/${note.id}/comments`, { method: "POST", body: JSON.stringify({ body: "ping @bob" }) })).status).toBe(201);
      const forBob = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
      await forBob.ready;

      const moved = await aliceSession.fetch(`/api/notes/${note.id}/move`, { method: "POST", body: JSON.stringify({ groupId: group.id, keepHistory }) });
      expect(moved.status).toBe(200);
      if (keepHistory) {
        await sleep(400);
        expect(forBob.messages).toEqual([]);
      } else {
        await until(() => forBob.messages.length === 1, "bob's message");
        expect(JSON.parse(forBob.messages[0]!)).toEqual({ type: "notification" });
      }
    }
  });

  it("doesn't tell an uploader whose only notification on the note is an upload_finished one, which the move keeps", async () => {
    const { ctx, alice, note, aliceSession } = await setup();
    const group = await seedGroup(ctx.db, "Garden", [{ userId: alice.id, role: "admin" }]);
    const [upload] = await ctx.db.insert(uploads).values({ noteId: note.id, uploaderId: alice.id, mime: "video/mp4", size: 10 }).returning({ id: uploads.id });
    expect((await aliceSession.fetch(`/api/uploads/${upload!.id}/finished`, { method: "POST", body: JSON.stringify({ blockId: "v1" }) })).status).toBe(204);
    const forAlice = connect(ctx, { origin: ctx.baseUrl, cookie: aliceSession.cookie });
    await forAlice.ready;

    expect((await aliceSession.fetch(`/api/notes/${note.id}/move`, { method: "POST", body: JSON.stringify({ groupId: group.id }) })).status).toBe(200);
    await sleep(400);
    expect(forAlice.messages).toEqual([]);
  });
});

describe("notifications socket: notifyCreated", () => {
  async function standalone(push: PushSink) {
    const { ctx, bob, bobSession } = await setup();
    const hub = createNotificationHub({ config: testConfig, gate: ctx.gate, push });
    const server = http.createServer();
    server.on("upgrade", (req, socket, head) => hub.handleUpgrade(req, socket, head));
    await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
    const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
    const ws = new WebSocket(origin.replace("http", "ws") + NOTIFICATIONS_SOCKET_PATH, { headers: { origin, cookie: bobSession.cookie } });
    const messages: string[] = [];
    ws.on("message", data => {
      if (!isReady(data.toString())) messages.push(data.toString());
    });
    await readyOf(ws);
    const stop = async () => {
      await hub.close();
      await new Promise<void>(resolve => server.close(() => resolve()));
    };
    return { hub, bob, messages, stop };
  }

  it("pings each recipient once and hands the rows to push", async () => {
    const calls: CreatedNotification[][] = [];
    const { hub, bob, messages, stop } = await standalone({ send: rows => calls.push([...rows]) });
    const rows: CreatedNotification[] = [
      { id: "n1", userId: bob.id, agentLabel: null },
      { id: "n2", userId: bob.id, agentLabel: "helper" },
    ];
    hub.notifyCreated(rows);
    await until(() => messages.length === 1, "one ping");
    await sleep(200);
    expect(messages.map(m => JSON.parse(m))).toEqual([{ type: "notification" }]);
    expect(calls).toEqual([rows]);
    await stop();
  });

  it("still pings when push throws, and does not call push for an empty list", async () => {
    let sends = 0;
    const { hub, bob, messages, stop } = await standalone({
      send: () => {
        sends += 1;
        throw new Error("push down");
      },
    });
    hub.notifyCreated([{ id: "n1", userId: bob.id, agentLabel: null }]);
    await until(() => messages.length === 1, "ping despite the failure");
    hub.notifyCreated([], [bob.id]);
    await until(() => messages.length === 2, "refresh without rows");
    expect(sends).toBe(1);
    await stop();
  });
});

describe("notifications socket: shutdown", () => {
  it("lets app.close() resolve with sockets open", async () => {
    const { ctx, bobSession } = await setup();
    const clients = [connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie }), connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie })];
    for (const c of clients) await c.ready;
    const started = Date.now();
    await ctx.destroy();
    expect(Date.now() - started).toBeLessThan(5_000);
    for (const c of clients) expect((await c.closed).code).toBe(1001);
  });

  it("terminates a peer that never answers the close handshake once the deadline passes", async () => {
    const { ctx, bobSession } = await setup({ notificationHub: { shutdownDeadlineMs: 300 } });
    const c = connect(ctx, { origin: ctx.baseUrl, cookie: bobSession.cookie });
    await c.ready;
    // A peer that stops reading never sees the close frame, so only terminate() can end it.
    c.ws.pause();
    const started = Date.now();
    await ctx.destroy();
    const took = Date.now() - started;
    expect(took).toBeGreaterThanOrEqual(250);
    expect(took).toBeLessThan(5_000);
  });
});
