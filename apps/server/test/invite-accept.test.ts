/** Every test builds its own app (fresh DB). Concurrency tests hold the invite row (or the users unique key) lock with a raw client, queue requests with `waitForLockWaiters`, then release - no sleeps. */
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq, sql } from "drizzle-orm";
import { SESSION_COOKIE } from "@knotebook/shared";
import { buildTestApp, freshLimiters, insertPasswordUser, testConfig } from "./helpers.js";
import { cookieOf, seedUser, waitForLockWaiters } from "./group-helpers.js";
import { handles, oneTimeLinks, siteSettings, users } from "../src/db/schema.js";
import type { AppDeps } from "../src/app.js";
import type { Db } from "../src/db/index.js";
import { generateAccessToken, hashToken } from "../src/auth/api-token.js";
import { generateOneTimeToken } from "../src/auth/one-time-link.js";
import { INVITE_INVALID_MESSAGE } from "../src/auth/tx/accept-invite.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";

// hashPassword is wrapped as vi.fn(actual): the default behaviour is the real implementation, while tests can assert whether it was called.
vi.mock("../src/auth/password.js", async () => {
  const actual = await vi.importActual<typeof import("../src/auth/password.js")>("../src/auth/password.js");
  return { ...actual, hashPassword: vi.fn(actual.hashPassword) };
});

import { hashPassword, HashBusyError } from "../src/auth/password.js";

afterEach(() => {
  vi.mocked(hashPassword).mockClear();
});

const PW = "correct-horse-battery-staple";
const NUL = String.fromCodePoint(0);
const USER_DTO_KEYS = ["autoVersions", "avatar", "displayName", "email", "handle", "hasPassword", "id", "isAdmin", "mustChangePassword", "noteHeaderButtons"];
const REDACTED = "接受邀請時發生非預期的資料庫錯誤（錯誤本體已遮蔽）";
const LOOKUP_REDACTED = "查詢邀請時發生非預期的資料庫錯誤（錯誤本體已遮蔽）";
const PARAMS_LEAK = /params: |"params"\s*:/;
const INVALID_BODY = { error: { code: "invite_invalid", message: INVITE_INVALID_MESSAGE } };

/** Collects pino output two ways: the `logMethod` hook (structured fields) and a stream (the whole output as a string). */
function logged() {
  const lines: Array<{ msg?: string; obj: Record<string, unknown> }> = [];
  const out: string[] = [];
  return {
    lines,
    out,
    options: {
      logger: {
        level: "info",
        stream: { write: (chunk: string) => void out.push(chunk) },
        hooks: {
          logMethod(this: unknown, args: unknown[], method: (...a: unknown[]) => void) {
            const [obj, msg] = args as [Record<string, unknown>, string | undefined];
            if (typeof obj === "object" && obj !== null) lines.push({ msg, obj });
            method.apply(this, args as never[]);
          },
        },
      },
    },
  };
}

async function setup(overrides: Partial<AppDeps> = {}) {
  const log = logged();
  const built = await buildTestApp(overrides, log.options);
  const admin = await seedUser(built.db, { isAdmin: true });
  return { ...built, log, admin, adminCookies: await cookieOf(admin.id) };
}

type Ctx = Awaited<ReturnType<typeof setup>>;

async function createInvite(ctx: Ctx, over: { expiresInDays?: number; label?: string } = {}): Promise<{ token: string; id: string; expiresAt: string }> {
  const res = await ctx.app.inject({
    method: "POST",
    url: "/api/admin/invites",
    cookies: ctx.adminCookies,
    payload: { expiresInDays: over.expiresInDays ?? 3, ...(over.label !== undefined ? { label: over.label } : {}) },
  });
  expect(res.statusCode, res.body).toBe(201);
  const body = res.json() as { token: string; invite: { id: string; expiresAt: string } };
  return { token: body.token, id: body.invite.id, expiresAt: body.invite.expiresAt };
}

function accept(app: FastifyInstance, body: object, remoteAddress?: string) {
  return app.inject({ method: "POST", url: "/api/auth/invite/accept", payload: body, ...(remoteAddress ? { remoteAddress } : {}) });
}

function inspect(app: FastifyInstance, token: string, remoteAddress?: string) {
  return app.inject({ method: "POST", url: "/api/auth/invite/inspect", payload: { token }, ...(remoteAddress ? { remoteAddress } : {}) });
}

function revoke(ctx: Ctx, id: string) {
  return ctx.app.inject({ method: "DELETE", url: `/api/admin/invites/${id}`, cookies: ctx.adminCookies });
}

async function linkOf(db: Db, id: string) {
  const [row] = await db.select().from(oneTimeLinks).where(eq(oneTimeLinks.id, id));
  return row!;
}

function expectInvalid(res: { statusCode: number; json(): unknown }) {
  expect(res.statusCode).toBe(410);
  expect(res.json()).toEqual(INVALID_BODY);
}

function expectPasswordLoginDisabled(res: { statusCode: number; json(): unknown }) {
  expect(res.statusCode).toBe(403);
  expect(res.json()).toMatchObject({ error: { code: "password_login_disabled" } });
}

async function setPasswordLogin(db: Db, enabled: boolean) {
  await db.update(siteSettings).set({ passwordLoginEnabled: enabled });
}

async function countOf(db: Db, table: "users" | "handles"): Promise<number> {
  const r = await db.execute<{ n: number }>(sql.raw(`select count(*)::int as n from ${table}`));
  return r.rows[0]!.n;
}

async function expectUnused(db: Db, id: string) {
  const link = await linkOf(db, id);
  expect(link.usedAt).toBeNull();
  expect(link.usedById).toBeNull();
}

describe("POST /api/auth/invite/accept (success)", () => {
  it("201 UserDto, regular user, lowercase email, display name defaults to the local part, default plan, valid session, last_login_at set, invite marked used, log carries only linkId/userId", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    const invite = await createInvite(ctx);
    const res = await accept(app, { token: invite.token, email: "New.Person@Example.COM", password: PW });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as Record<string, unknown>;
    expect(Object.keys(body).sort()).toEqual(USER_DTO_KEYS);
    expect(body).toMatchObject({
      email: "new.person@example.com",
      displayName: "new.person",
      isAdmin: false,
      mustChangePassword: false,
      hasPassword: true,
      autoVersions: true,
      noteHeaderButtons: ["favorite", "width"],
      avatar: null,
    });
    const id = body.id as string;

    const session = res.cookies.find(c => c.name === SESSION_COOKIE);
    expect(session, "回應應帶 session cookie").toBeDefined();
    expect((await app.inject({ method: "GET", url: "/api/auth/me", cookies: { [SESSION_COOKIE]: session!.value } })).statusCode).toBe(200);

    const [row] = await db.select().from(users).where(eq(users.id, id));
    const [settings] = await db.select({ p: siteSettings.defaultUserStoragePlanId }).from(siteSettings);
    expect({ isAdmin: row!.isAdmin, mustChangePassword: row!.mustChangePassword, email: row!.email, plan: row!.storagePlanId }).toEqual({
      isAdmin: false,
      mustChangePassword: false,
      email: "new.person@example.com",
      plan: settings!.p,
    });
    expect(row!.lastLoginAt).not.toBeNull();
    const [reg] = await db.select().from(handles).where(eq(handles.handle, row!.handle));
    expect(reg).toMatchObject({ state: "live", userId: id, handle: body.handle });

    const link = await linkOf(db, invite.id);
    expect(link.usedAt).not.toBeNull();
    expect(link.usedById).toBe(id);
    expect(link.revokedAt).toBeNull();

    expect((await app.inject({ method: "POST", url: "/api/auth/login", payload: { email: "new.person@example.com", password: PW } })).statusCode).toBe(200);

    const used = ctx.log.lines.filter(l => l.msg === "邀請已使用");
    expect(used.map(l => l.obj)).toEqual([{ linkId: invite.id, userId: id }]);
  });

  it("\"allow self-registration with password\" off -> inspect 200, accept 201", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    await db.update(siteSettings).set({ registrationEnabled: false });
    const invite = await createInvite(ctx);
    expect((await inspect(app, invite.token)).statusCode).toBe(200);
    const res = await accept(app, { token: invite.token, email: "ia2@example.com", password: PW });
    expect(res.statusCode, res.body).toBe(201);
  });

  it("strict: extra isAdmin -> 400 invalid_body with the invite unused; missing password -> 400", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    const invite = await createInvite(ctx);
    const extra = await accept(app, { token: invite.token, email: "ia3@example.com", password: PW, isAdmin: true });
    expect(extra.statusCode).toBe(400);
    expect(extra.json()).toMatchObject({ error: { code: "invalid_body" } });
    const missing = await accept(app, { token: invite.token, email: "ia3@example.com" });
    expect(missing.statusCode).toBe(400);
    expect(missing.json()).toMatchObject({ error: { code: "invalid_body" } });
    await expectUnused(db, invite.id);
    expect(await db.select().from(users).where(eq(users.email, "ia3@example.com"))).toEqual([]);
  });
});

describe("POST /api/auth/invite/inspect", () => {
  it("200 returns only expiresAt (equal to the create response); 3 calls don't consume it; 410 after accept; response and log contain no token, hash or note", async () => {
    const ctx = await setup();
    const { app } = ctx;
    const label = "secret-label-285";
    const invite = await createInvite(ctx, { label });
    const inspected: string[] = [];
    for (let i = 0; i < 3; i++) {
      const res = await inspect(app, invite.token);
      expect(res.statusCode).toBe(200);
      expect(Object.keys(res.json()).sort()).toEqual(["expiresAt"]);
      expect(res.json().expiresAt).toBe(invite.expiresAt);
      inspected.push(res.body);
    }
    const res = await accept(app, { token: invite.token, email: "ia4@example.com", password: PW });
    expect(res.statusCode, res.body).toBe(201);
    expectInvalid(await inspect(app, invite.token));
    for (const text of [...inspected, res.body, ctx.log.out.join("")]) {
      expect(text).not.toContain(invite.token);
      expect(text).not.toContain(hashToken(invite.token));
      expect(text).not.toContain(label);
    }
  });

  it("inspect strict: extra field -> 400 invalid_body; missing token -> 400", async () => {
    const ctx = await setup();
    const { app } = ctx;
    const invite = await createInvite(ctx);
    const extra = await app.inject({ method: "POST", url: "/api/auth/invite/inspect", payload: { token: invite.token, x: 1 } });
    expect(extra.statusCode).toBe(400);
    expect(extra.json()).toMatchObject({ error: { code: "invalid_body" } });
    const missing = await app.inject({ method: "POST", url: "/api/auth/invite/inspect", payload: {} });
    expect(missing.statusCode).toBe(400);
  });
});

describe("every invalid case gives 410 without revealing the reason (security-critical: enumeration)", () => {
  it("used, revoked, expired, well-formed but unknown, too short, access-token shaped, empty string, reset token -> inspect and accept return the same 410 body", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    const used = await createInvite(ctx);
    expect((await accept(app, { token: used.token, email: "first@example.com", password: PW })).statusCode).toBe(201);
    const revoked = await createInvite(ctx);
    expect((await revoke(ctx, revoked.id)).statusCode).toBe(204);
    const expired = await createInvite(ctx);
    await db.execute(sql`update one_time_links set created_at = now() - interval '10 days', expires_at = now() - interval '1 minute' where id = ${expired.id}`);
    const target = await insertPasswordUser(db);
    const resetRes = await app.inject({ method: "POST", url: `/api/admin/users/${target.id}/password-reset`, cookies: ctx.adminCookies, payload: { expiresInHours: 1 } });
    expect(resetRes.statusCode, resetRes.body).toBe(201);
    const resetToken = (resetRes.json() as { token: string }).token;

    const tokens: Array<[string, string]> = [
      ["已用", used.token],
      ["已撤銷", revoked.token],
      ["已過期", expired.token],
      ["格式合法但查無", generateOneTimeToken("invite")],
      ["太短", "knbi_short"],
      ["access token", generateAccessToken()],
      ["空字串", ""],
      ["重設 token", resetToken],
    ];
    for (const [name, token] of tokens) {
      const i = await inspect(app, token);
      expect(i.statusCode, `inspect ${name}`).toBe(410);
      expect(i.json(), `inspect ${name}`).toEqual(INVALID_BODY);
      const a = await accept(app, { token, email: "second@example.com", password: PW });
      expect(a.statusCode, `accept ${name}`).toBe(410);
      expect(a.json(), `accept ${name}`).toEqual(INVALID_BODY);
    }
    expect(await db.select().from(users).where(eq(users.email, "second@example.com"))).toEqual([]);
  });

  it("DB-level kind isolation: a password_reset row with a matching hash and invite shape -> inspect and accept 410, row unused", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    const target = await insertPasswordUser(db);
    const t = generateOneTimeToken("invite");
    const [row] = await db
      .insert(oneTimeLinks)
      .values({ kind: "password_reset", tokenHash: hashToken(t), targetUserId: target.id, expiresAt: sql`now() + interval '1 hour'` })
      .returning({ id: oneTimeLinks.id });
    expectInvalid(await inspect(app, t));
    expectInvalid(await accept(app, { token: t, email: "ia6@example.com", password: PW }));
    expect((await linkOf(db, row!.id)).usedAt).toBeNull();
  });

  it("reverse: a real invite token against the reset endpoint -> 410 reset_link_invalid, invite unused", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    const invite = await createInvite(ctx);
    const i = await app.inject({ method: "POST", url: "/api/auth/password-reset/inspect", payload: { token: invite.token } });
    expect(i.statusCode).toBe(410);
    expect(i.json()).toMatchObject({ error: { code: "reset_link_invalid" } });
    const c = await app.inject({ method: "POST", url: "/api/auth/password-reset", payload: { token: invite.token, newPassword: PW } });
    expect(c.statusCode).toBe(410);
    expect(c.json()).toMatchObject({ error: { code: "reset_link_invalid" } });
    await expectUnused(db, invite.id);
  });
});

describe("single use and revoke concurrency (security-critical)", () => {
  it("after one success, the same token accepted again (different email) -> 410, only one new account", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    const invite = await createInvite(ctx);
    expect((await accept(app, { token: invite.token, email: "once-a@example.com", password: PW })).statusCode).toBe(201);
    expectInvalid(await accept(app, { token: invite.token, email: "once-b@example.com", password: PW }));
    expect(await db.select().from(users).where(eq(users.email, "once-b@example.com"))).toEqual([]);
  });

  it("concurrent: two accepts (different emails) queued while a raw client holds the invite row FOR UPDATE -> after release [201, 410], exactly one new account, used_by_id is the 201 one", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    const invite = await createInvite(ctx);
    const usersBefore = await countOf(db, "users");
    const client = await db.$client.connect();
    let a: ReturnType<typeof accept> | undefined;
    let b: ReturnType<typeof accept> | undefined;
    try {
      await client.query("begin");
      await client.query("select id from one_time_links where id = $1 for update", [invite.id]);
      a = accept(app, { token: invite.token, email: "race-a@example.com", password: PW });
      b = accept(app, { token: invite.token, email: "race-b@example.com", password: PW });
      await waitForLockWaiters(db.$client, 2);
    } finally {
      await client.query("commit");
      client.release();
    }
    const results = await Promise.all([a!, b!]);
    expect(results.map(r => r.statusCode).sort()).toEqual([201, 410]);
    expect(results.find(r => r.statusCode === 410)!.json()).toEqual(INVALID_BODY);
    expect(await countOf(db, "users")).toBe(usersBefore + 1);
    const winner = results.find(r => r.statusCode === 201)!.json() as { id: string };
    expect((await linkOf(db, invite.id)).usedById).toBe(winner.id);
  });

  it("redeem first: accept queues on the invite row lock before the revoke -> accept 201, revoke 409 invite_used; row has used_at, revoked_at NULL", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    const invite = await createInvite(ctx);
    const client = await db.$client.connect();
    let done: ReturnType<typeof accept> | undefined;
    let revoked: ReturnType<typeof revoke> | undefined;
    try {
      await client.query("begin");
      await client.query("select id from one_time_links where id = $1 for update", [invite.id]);
      done = accept(app, { token: invite.token, email: "ia8a@example.com", password: PW });
      await waitForLockWaiters(db.$client, 1);
      revoked = revoke(ctx, invite.id);
      await waitForLockWaiters(db.$client, 2);
    } finally {
      await client.query("commit");
      client.release();
    }
    const [doneRes, revokedRes] = await Promise.all([done!, revoked!]);
    expect(doneRes.statusCode, doneRes.body).toBe(201);
    expect(revokedRes.statusCode, revokedRes.body).toBe(409);
    expect(revokedRes.json()).toMatchObject({ error: { code: "invite_used" } });
    const link = await linkOf(db, invite.id);
    expect(link.usedAt).not.toBeNull();
    expect(link.revokedAt).toBeNull();
  });

  it("revoke first: revoke queues on the invite row lock before the accept -> revoke 204, accept 410; row has revoked_at, used_at NULL; no new account", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    const invite = await createInvite(ctx);
    const usersBefore = await countOf(db, "users");
    const client = await db.$client.connect();
    let done: ReturnType<typeof accept> | undefined;
    let revoked: ReturnType<typeof revoke> | undefined;
    try {
      await client.query("begin");
      await client.query("select id from one_time_links where id = $1 for update", [invite.id]);
      revoked = revoke(ctx, invite.id);
      await waitForLockWaiters(db.$client, 1);
      done = accept(app, { token: invite.token, email: "ia8b@example.com", password: PW });
      await waitForLockWaiters(db.$client, 2);
    } finally {
      await client.query("commit");
      client.release();
    }
    const [doneRes, revokedRes] = await Promise.all([done!, revoked!]);
    expect(revokedRes.statusCode).toBe(204);
    expectInvalid(doneRes);
    const link = await linkOf(db, invite.id);
    expect(link.revokedAt).not.toBeNull();
    expect(link.usedAt).toBeNull();
    expect(await countOf(db, "users")).toBe(usersBefore);
  });
});

describe("checks before argon2 (security-critical)", () => {
  it("email already exists (mixed-case old row) -> 409 email_taken, hashPassword not called, invite unused", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    await db.insert(users).values({ email: "Taken@x.example", displayName: "Old" });
    const invite = await createInvite(ctx);
    vi.mocked(hashPassword).mockClear();
    const res = await accept(app, { token: invite.token, email: "taken@x.example", password: PW });
    expect(res.statusCode).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: "email_taken" } });
    expect(hashPassword).not.toHaveBeenCalled();
    await expectUnused(db, invite.id);
  });

  it("concurrent: another connection holds an uncommitted users row with the same email -> accept waits on users_email_unique -> 409 email_taken after the commit; invite unused, no extra handles row", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    const invite = await createInvite(ctx);
    const handlesBefore = await countOf(db, "handles");
    const client = await db.$client.connect();
    let pending: ReturnType<typeof accept> | undefined;
    try {
      await client.query("begin");
      await client.query("insert into users (email, display_name) values ('race@x.example', 'R')");
      pending = accept(app, { token: invite.token, email: "race@x.example", password: PW });
      await waitForLockWaiters(db.$client, 1);
    } finally {
      await client.query("commit");
      client.release();
    }
    const res = await pending!;
    expect(res.statusCode, res.body).toBe(409);
    expect(res.json()).toMatchObject({ error: { code: "email_taken" } });
    await expectUnused(db, invite.id);
    expect(await countOf(db, "handles")).toBe(handlesBefore);
  });

  it("bad body, invalid token, 11-char password and password login off all skip hashPassword and leave the invite unused; the successful call hashes exactly once", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    const invite = await createInvite(ctx);
    vi.mocked(hashPassword).mockClear();
    expect((await accept(app, { token: invite.token, email: "not-an-email", password: PW })).statusCode).toBe(400);
    expectInvalid(await accept(app, { token: generateOneTimeToken("invite"), email: "ia10@example.com", password: PW }));
    const short = await accept(app, { token: invite.token, email: "ia10@example.com", password: "a".repeat(11) });
    expect(short.statusCode).toBe(400);
    expect(short.json()).toMatchObject({ error: { code: "password_too_short" } });
    await setPasswordLogin(db, false);
    expectPasswordLoginDisabled(await accept(app, { token: invite.token, email: "ia10@example.com", password: PW }));
    expect(hashPassword).not.toHaveBeenCalled();
    await expectUnused(db, invite.id);
    await setPasswordLogin(db, true);
    expect((await accept(app, { token: invite.token, email: "ia10@example.com", password: PW })).statusCode).toBe(201);
    expect(hashPassword).toHaveBeenCalledTimes(1);
  });
});

describe("password login switch (security-critical: nothing consumed)", () => {
  it("DB off -> inspect and accept 403, row untouched, no new account; switched back on -> accept with the same token 201", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    const invite = await createInvite(ctx);
    const before = await linkOf(db, invite.id);
    const usersBefore = await countOf(db, "users");
    await setPasswordLogin(db, false);
    expectPasswordLoginDisabled(await inspect(app, invite.token));
    expectPasswordLoginDisabled(await accept(app, { token: invite.token, email: "ia11@example.com", password: PW }));
    const after = await linkOf(db, invite.id);
    expect({ usedAt: after.usedAt, revokedAt: after.revokedAt, expiresAt: after.expiresAt.toISOString() }).toEqual({
      usedAt: null,
      revokedAt: null,
      expiresAt: before.expiresAt.toISOString(),
    });
    expect(await countOf(db, "users")).toBe(usersBefore);
    await setPasswordLogin(db, true);
    expect((await accept(app, { token: invite.token, email: "ia11@example.com", password: PW })).statusCode).toBe(201);
  });

  it("PASSWORD_LOGIN_FORCE_ENABLE + DB off -> inspect 200, accept 201", async () => {
    const ctx = await setup({ config: { ...testConfig, passwordLoginForceEnable: true } });
    const { app, db } = ctx;
    await setPasswordLogin(db, false);
    const invite = await createInvite(ctx);
    expect((await inspect(app, invite.token)).statusCode).toBe(200);
    expect((await accept(app, { token: invite.token, email: "ia11f@example.com", password: PW })).statusCode).toBe(201);
  });

  it("ordering: with the DB off, well-formed unknown and revoked tokens -> inspect and accept both 410 (not 403)", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    const revoked = await createInvite(ctx);
    expect((await revoke(ctx, revoked.id)).statusCode).toBe(204);
    await setPasswordLogin(db, false);
    for (const token of [generateOneTimeToken("invite"), revoked.token]) {
      expectInvalid(await inspect(app, token));
      expectInvalid(await accept(app, { token, email: "ia11o@example.com", password: PW }));
    }
  });
});

describe("hash busy, display name", () => {
  it("HashBusyError -> 429 server_busy, invite unused; resending -> 201", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    const invite = await createInvite(ctx);
    vi.mocked(hashPassword).mockRejectedValueOnce(new HashBusyError());
    const busy = await accept(app, { token: invite.token, email: "ia12@example.com", password: PW });
    expect(busy.statusCode).toBe(429);
    expect(busy.json()).toMatchObject({ error: { code: "server_busy" } });
    await expectUnused(db, invite.id);
    expect((await accept(app, { token: invite.token, email: "ia12@example.com", password: PW })).statusCode).toBe(201);
  });

  it("display name is trimmed; containing NUL -> 400; omitted -> local part; a local part longer than 100 code points is cut to 100", async () => {
    const ctx = await setup();
    const { app } = ctx;
    const a = await createInvite(ctx);
    const trimmed = await accept(app, { token: a.token, email: "ann@example.com", password: PW, displayName: "  Ann  " });
    expect(trimmed.statusCode, trimmed.body).toBe(201);
    expect(trimmed.json().displayName).toBe("Ann");

    const b = await createInvite(ctx);
    const nul = await accept(app, { token: b.token, email: "nul@example.com", password: PW, displayName: `a${NUL}b` });
    expect(nul.statusCode).toBe(400);
    expect(nul.json()).toMatchObject({ error: { code: "invalid_body" } });
    const plain = await accept(app, { token: b.token, email: "plain.local@example.com", password: PW });
    expect(plain.statusCode, plain.body).toBe(201);
    expect(plain.json().displayName).toBe("plain.local");

    const c = await createInvite(ctx);
    const longLocal = `${"a".repeat(242)}@example.com`;
    const long = await accept(app, { token: c.token, email: longLocal, password: PW });
    expect(long.statusCode, long.body).toBe(201);
    expect(long.json().displayName).toBe("a".repeat(100));
  });
});

describe("error redaction", () => {
  it("unexpected DB error inside the transaction -> 500, log redacted (accept-invite context, no password hash, no params); invite unused", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    const invite = await createInvite(ctx);
    await db.execute(sql.raw("ALTER TABLE users ADD CONSTRAINT t285_block CHECK (false) NOT VALID"));
    const res = await accept(app, { token: invite.token, email: "ia14@example.com", password: PW });
    // Leak assertions come first: when the redaction is removed, it should fail here rather than be masked by the later structure assertions.
    const out = ctx.log.out.join("");
    expect(out).not.toContain("$argon2");
    expect(out).not.toMatch(PARAMS_LEAK);
    expect(res.statusCode).toBe(500);
    expect(ctx.log.lines.some(l => l.obj.context === "接受邀請")).toBe(true);
    expect(out).toContain(REDACTED);
    await expectUnused(db, invite.id);
  });

  it("unexpected DB error in the hash lookup outside the transaction -> inspect and accept both 500, log redacted (no token_hash, no params)", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    const invite = await createInvite(ctx);
    await db.execute(sql.raw("ALTER TABLE one_time_links RENAME COLUMN token_hash TO th_t285"));
    // The 64-hex scan covers only the logs after these two requests (setup and invite-creation logs don't count), so sha256-shaped fields elsewhere don't cause false reds.
    const mark = ctx.log.out.length;
    const inspected = await inspect(app, invite.token);
    const accepted = await accept(app, { token: invite.token, email: "ia14b@example.com", password: PW });
    const out = ctx.log.out.join("");
    expect(out).not.toContain(hashToken(invite.token));
    expect(ctx.log.out.slice(mark).join("")).not.toMatch(/[0-9a-f]{64}/);
    expect(out).not.toMatch(PARAMS_LEAK);
    expect(inspected.statusCode).toBe(500);
    expect(accepted.statusCode).toBe(500);
    expect(out.split(LOOKUP_REDACTED).length - 1).toBe(2);
  });
});

function inviteLimiters(over: { miss?: number; attempt?: number }): Pick<AppDeps, "limiters"> {
  return {
    limiters: freshLimiters({
      ...(over.miss !== undefined ? { oneTimeLinkMiss: new FixedWindowLimiter({ limit: over.miss, windowMs: 60_000 }) } : {}),
      ...(over.attempt !== undefined ? { oneTimeLinkAttempt: new FixedWindowLimiter({ limit: over.attempt, windowMs: 3_600_000 }) } : {}),
    }),
  };
}

function expectTooMany(res: { statusCode: number; json(): unknown }) {
  expect(res.statusCode).toBe(429);
  expect(res.json()).toMatchObject({ error: { code: "too_many_requests", message: "Too many requests. Wait a moment and try again." } });
}

describe("rate limiter: miss limiter (key=ip, charged only when no valid invite is found)", () => {
  it("(security-critical: a password 403 consumes no limiter) miss limit 1, attempt limit 2; with password login off, 12 accepts in a row on the same valid invite are all 403; after re-enabling -> 201; then one invalid token -> 410 (not 429)", async () => {
    const ctx = await setup(inviteLimiters({ miss: 1, attempt: 2 }));
    const { app, db } = ctx;
    const invite = await createInvite(ctx);
    await setPasswordLogin(db, false);
    const closed: number[] = [];
    for (let i = 0; i < 12; i += 1) closed.push((await accept(app, { token: invite.token, email: "ib1@example.com", password: PW })).statusCode);
    expect(closed).toEqual(Array.from({ length: 12 }, () => 403));
    const inspected: number[] = [];
    for (let i = 0; i < 3; i += 1) inspected.push((await inspect(app, invite.token)).statusCode);
    expect(inspected).toEqual([403, 403, 403]);
    await setPasswordLogin(db, true);
    const opened = await accept(app, { token: invite.token, email: "ib1@example.com", password: PW });
    expect(opened.statusCode, opened.body).toBe(201);
    expectInvalid(await accept(app, { token: generateOneTimeToken("invite"), email: "ib1b@example.com", password: PW }));
  });

  it("(security-critical: throttling doesn't block valid tokens) miss limit 3; three invalid requests from one IP (two inspect, one accept, each a new token) -> 410, the fourth -> 429; the same IP's valid invite inspect 200, accept 201; another IP's invalid -> 410", async () => {
    const ctx = await setup(inviteLimiters({ miss: 3 }));
    const { app } = ctx;
    const valid = await createInvite(ctx);
    expectInvalid(await inspect(app, generateOneTimeToken("invite")));
    expectInvalid(await inspect(app, generateOneTimeToken("invite")));
    expectInvalid(await accept(app, { token: generateOneTimeToken("invite"), email: "ib2@example.com", password: PW }));
    expectTooMany(await inspect(app, generateOneTimeToken("invite")));
    const ok = await inspect(app, valid.token);
    expect(ok.statusCode, ok.body).toBe(200);
    const created = await accept(app, { token: valid.token, email: "ib2@example.com", password: PW });
    expect(created.statusCode, created.body).toBe(201);
    expectInvalid(await inspect(app, generateOneTimeToken("invite"), "10.0.0.2"));
  });

  it("(one limiter shared across kinds) miss limit 2; two invalid reset tokens from one IP -> 410; a third invalid invite inspect -> 429", async () => {
    const ctx = await setup(inviteLimiters({ miss: 2 }));
    const { app } = ctx;
    for (let i = 0; i < 2; i += 1) {
      const res = await app.inject({ method: "POST", url: "/api/auth/password-reset/inspect", payload: { token: generateOneTimeToken("password_reset") } });
      expect(res.statusCode).toBe(410);
    }
    expectTooMany(await inspect(app, generateOneTimeToken("invite")));
  });

  it("(a 410 inside the transaction doesn't charge the miss limiter) miss limit 1; accept queues on the invite row lock and gets 410 inside the transaction after the revoke commits; then one invalid token -> 410 (not 429)", async () => {
    const ctx = await setup(inviteLimiters({ miss: 1 }));
    const { app, db } = ctx;
    const invite = await createInvite(ctx);
    const client = await db.$client.connect();
    let pending: ReturnType<typeof accept> | undefined;
    try {
      await client.query("begin");
      await client.query("select id from one_time_links where id = $1 for update", [invite.id]);
      await client.query("update one_time_links set revoked_at = now() where id = $1", [invite.id]);
      pending = accept(app, { token: invite.token, email: "ib7@example.com", password: PW });
      await waitForLockWaiters(db.$client, 1);
    } finally {
      await client.query("commit");
      client.release();
    }
    expectInvalid(await pending!);
    expectInvalid(await inspect(app, generateOneTimeToken("invite")));
  });
});

describe("rate limiter: per-link attempt limiter (key=link:id, charged only once password login is effectively on)", () => {
  it("attempt limit 2; two existing-email requests on one invite -> 409, the third -> 429 without calling hashPassword, invite unused; another invite -> 201", async () => {
    const ctx = await setup(inviteLimiters({ attempt: 2 }));
    const { app, db } = ctx;
    await db.insert(users).values({ email: "taken@ib4.example", displayName: "Old" });
    const a = await createInvite(ctx);
    const b = await createInvite(ctx);
    for (let i = 0; i < 2; i += 1) {
      const res = await accept(app, { token: a.token, email: "taken@ib4.example", password: PW });
      expect(res.statusCode).toBe(409);
    }
    const third = await accept(app, { token: a.token, email: "fresh@ib4.example", password: PW });
    expectTooMany(third);
    expect(vi.mocked(hashPassword)).not.toHaveBeenCalled();
    await expectUnused(db, a.id);
    const other = await accept(app, { token: b.token, email: "fresh@ib4.example", password: PW });
    expect(other.statusCode, other.body).toBe(201);
  });

  it("attempt limit 1; three inspects of the same token don't charge it -> accept 201", async () => {
    const ctx = await setup(inviteLimiters({ attempt: 1 }));
    const { app } = ctx;
    const invite = await createInvite(ctx);
    for (let i = 0; i < 3; i += 1) expect((await inspect(app, invite.token)).statusCode).toBe(200);
    const res = await accept(app, { token: invite.token, email: "ib5@example.com", password: PW });
    expect(res.statusCode, res.body).toBe(201);
  });

  it("production limit of 10: ten existing-email requests on one invite -> 409; the 11th -> 429", async () => {
    const ctx = await setup();
    const { app, db } = ctx;
    await db.insert(users).values({ email: "taken@ib6.example", displayName: "Old" });
    const invite = await createInvite(ctx);
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) statuses.push((await accept(app, { token: invite.token, email: "taken@ib6.example", password: PW })).statusCode);
    expect(statuses).toEqual([...Array.from({ length: 10 }, () => 409), 429]);
  });
});

describe("does not charge REGISTER_LIMIT", () => {
  it("production limiter; one accept each for 11 different invites from one IP -> all 201", async () => {
    const ctx = await setup();
    const { app } = ctx;
    const statuses: number[] = [];
    for (let i = 0; i < 11; i += 1) {
      const invite = await createInvite(ctx);
      statuses.push((await accept(app, { token: invite.token, email: `ib8-${i}@example.com`, password: PW })).statusCode);
    }
    expect(statuses).toEqual(Array.from({ length: 11 }, () => 201));
  });
});
