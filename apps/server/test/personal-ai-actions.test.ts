import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import { PERSONAL_AI_ACTIONS_MAX, SESSION_COOKIE } from "@knotebook/shared";
import type { FastifyInstance } from "fastify";
import { apiTokens, personalAiActions, users } from "../src/db/schema.js";
import type { Db } from "../src/db/index.js";
import type { AppDeps } from "../src/app.js";
import { generateAccessToken, hashToken } from "../src/auth/api-token.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { writePersonalAiActionPositionsInTx } from "../src/ai/tx/personal-actions.js";
import { buildTestApp, freshLimiters, insertPasswordUser, signTestSession } from "./helpers.js";

const BASE = "/api/ai/personal-actions";

interface Person {
  id: string;
  cookie: string;
}

async function person(db: Db): Promise<Person> {
  const user = await insertPasswordUser(db);
  return { id: user.id, cookie: await signTestSession({ userId: user.id, tv: 0 }) };
}

async function setup(overrides: Partial<AppDeps> = {}): Promise<{ app: FastifyInstance; db: Db; alice: Person; bob: Person }> {
  const { app, db } = await buildTestApp(overrides);
  return { app, db, alice: await person(db), bob: await person(db) };
}

function send(app: FastifyInstance, who: Person | null, method: "GET" | "POST" | "PATCH" | "DELETE" | "PUT", url: string, payload?: unknown) {
  return app.inject({
    method,
    url,
    ...(who ? { cookies: { [SESSION_COOKIE]: who.cookie } } : {}),
    ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
  });
}

async function create(app: FastifyInstance, who: Person, name: string, instruction = `do ${name}`) {
  const res = await send(app, who, "POST", BASE, { name, instruction });
  expect(res.statusCode, res.body).toBe(201);
  return res.json() as { id: string; name: string; instruction: string };
}

async function listed(app: FastifyInstance, who: Person) {
  const res = await send(app, who, "GET", BASE);
  expect(res.statusCode).toBe(200);
  return (res.json() as { actions: Array<{ id: string; name: string; instruction: string }> }).actions;
}

async function insertRows(db: Db, userId: string, count: number) {
  await db.insert(personalAiActions).values(
    Array.from({ length: count }, (_, i) => ({ userId, name: `seed ${i}`, instruction: "seed", position: i })),
  );
}

async function rowsOf(db: Db, userId: string) {
  return db
    .select()
    .from(personalAiActions)
    .where(eq(personalAiActions.userId, userId))
    .orderBy(asc(personalAiActions.position), asc(personalAiActions.id));
}

describe("saved AI actions API (#697)", () => {
  it("CRUD round trip lists actions by position", async () => {
    const { app, alice } = await setup();
    expect(await listed(app, alice)).toEqual([]);

    const first = await create(app, alice, "  Cafe\u0301  ", "  Translate to Japanese  ");
    expect(first).toEqual({ id: expect.any(String), name: "Caf\u00e9", instruction: "Translate to Japanese" });
    const second = await create(app, alice, "Summarise");
    expect(await listed(app, alice)).toEqual([first, second]);

    const patched = await send(app, alice, "PATCH", `${BASE}/${second.id}`, { instruction: "Summarise in three bullets" });
    expect(patched.statusCode).toBe(200);
    expect(patched.json()).toEqual({ id: second.id, name: "Summarise", instruction: "Summarise in three bullets" });

    const renamed = await send(app, alice, "PATCH", `${BASE}/${first.id}`, { name: "Japanese" });
    expect(renamed.json()).toEqual({ id: first.id, name: "Japanese", instruction: "Translate to Japanese" });

    const deleted = await send(app, alice, "DELETE", `${BASE}/${first.id}`);
    expect(deleted.statusCode).toBe(204);
    expect(deleted.body).toBe("");
    expect(await listed(app, alice)).toEqual([{ id: second.id, name: "Summarise", instruction: "Summarise in three bullets" }]);

    const third = await create(app, alice, "Third");
    expect((await listed(app, alice)).map(a => a.id)).toEqual([second.id, third.id]);
  });

  it("create appends after a reorder with gaps", async () => {
    const { app, db, alice } = await setup();
    const a = await create(app, alice, "a");
    const b = await create(app, alice, "b");
    const c = await create(app, alice, "c");
    await db.update(personalAiActions).set({ position: 5 }).where(eq(personalAiActions.id, b.id));
    await db.update(personalAiActions).set({ position: 9 }).where(eq(personalAiActions.id, c.id));
    await db.update(personalAiActions).set({ position: 0 }).where(eq(personalAiActions.id, a.id));

    const d = await create(app, alice, "d");
    const [row] = await db.select().from(personalAiActions).where(eq(personalAiActions.id, d.id));
    expect(row!.position).toBe(10);
    expect((await listed(app, alice)).map(x => x.id)).toEqual([a.id, b.id, c.id, d.id]);
  });

  it("the 21st create is 409 ai_action_limit", async () => {
    const { app, db, alice } = await setup();
    await insertRows(db, alice.id, PERSONAL_AI_ACTIONS_MAX);
    const res = await send(app, alice, "POST", BASE, { name: "one more", instruction: "x" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error).toEqual({
      code: "ai_action_limit",
      message: "You already have the maximum of 20 saved AI actions. Delete one first.",
    });
    expect(await rowsOf(db, alice.id)).toHaveLength(PERSONAL_AI_ACTIONS_MAX);
  });

  it("25 parallel creates starting from 19 leave exactly 20 rows", async () => {
    // A long lock timeout so that a slow machine queues the creates instead of answering server_busy.
    const { app, db, alice } = await setup({ storageLockTimeoutMs: 60_000 });
    await insertRows(db, alice.id, PERSONAL_AI_ACTIONS_MAX - 1);
    const results = await Promise.all(
      Array.from({ length: 25 }, (_, i) => send(app, alice, "POST", BASE, { name: `parallel ${i}`, instruction: "x" })),
    );
    const statuses = results.map(r => r.statusCode);
    expect(statuses.filter(s => s === 201)).toHaveLength(1);
    const refused = results.filter(r => r.statusCode !== 201);
    expect(refused).toHaveLength(24);
    for (const r of refused) {
      expect(r.statusCode).toBe(409);
      expect(r.json().error.code).toBe("ai_action_limit");
    }
    expect(await rowsOf(db, alice.id)).toHaveLength(PERSONAL_AI_ACTIONS_MAX);
  });

  it("a duplicate name in another letter case is 409 ai_action_name_taken on create and on rename", async () => {
    const { app, db, alice, bob } = await setup();
    await create(app, alice, "Translate");
    const dup = await send(app, alice, "POST", BASE, { name: "tRANSLATE", instruction: "x" });
    expect(dup.statusCode).toBe(409);
    expect(dup.json().error).toEqual({ code: "ai_action_name_taken", message: "You already have a saved AI action with that name." });

    const other = await create(app, alice, "Other");
    const rename = await send(app, alice, "PATCH", `${BASE}/${other.id}`, { name: "TRANSLATE" });
    expect(rename.statusCode).toBe(409);
    expect(rename.json().error.code).toBe("ai_action_name_taken");
    expect((await rowsOf(db, alice.id)).map(r => r.name)).toEqual(["Translate", "Other"]);

    // Names are unique per user only.
    await create(app, bob, "translate");
  });

  it("a rename racing a create of the same name gives one success and one 409, never 500", async () => {
    const { app, db, alice } = await setup();
    for (let i = 0; i < 10; i++) {
      const target = await create(app, alice, `old ${i}`);
      const name = `Race ${i}`;
      const [renamed, created] = await Promise.all([
        send(app, alice, "PATCH", `${BASE}/${target.id}`, { name }),
        send(app, alice, "POST", BASE, { name: name.toLowerCase(), instruction: "x" }),
      ]);
      const statuses = [renamed.statusCode, created.statusCode].sort((x, y) => x - y);
      expect([[200, 409], [201, 409]]).toContainEqual(statuses);
      const loser = renamed.statusCode === 409 ? renamed : created;
      expect(loser.json().error.code).toBe("ai_action_name_taken");
      await db.delete(personalAiActions).where(eq(personalAiActions.userId, alice.id));
    }
  });

  it("renaming to your own name in another letter case is allowed", async () => {
    const { app, db, alice } = await setup();
    const action = await create(app, alice, "Translate");
    const res = await send(app, alice, "PATCH", `${BASE}/${action.id}`, { name: "translate" });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ id: action.id, name: "translate", instruction: action.instruction });
    const rows = await rowsOf(db, alice.id);
    expect(rows.map(r => [r.id, r.name])).toEqual([[action.id, "translate"]]);
  });

  it("another user's id is 404 on PATCH and DELETE and absent from GET", async () => {
    const { app, db, alice, bob } = await setup();
    const bobs = await create(app, bob, "Bob's");
    const notFound = { code: "not_found", message: "No saved AI action with that id." };

    const patch = await send(app, alice, "PATCH", `${BASE}/${bobs.id}`, { name: "Mine now" });
    expect(patch.statusCode).toBe(404);
    expect(patch.json().error).toEqual(notFound);
    const del = await send(app, alice, "DELETE", `${BASE}/${bobs.id}`);
    expect(del.statusCode).toBe(404);
    expect(del.json().error).toEqual(notFound);
    const missing = await send(app, alice, "DELETE", `${BASE}/${randomUUID()}`);
    expect(missing.statusCode).toBe(404);
    expect(missing.json().error).toEqual(notFound);

    expect(await listed(app, alice)).toEqual([]);
    expect(await listed(app, bob)).toEqual([bobs]);
    expect((await rowsOf(db, bob.id)).map(r => r.name)).toEqual(["Bob's"]);
  });

  it("a non-UUID id is 404 on PATCH and DELETE", async () => {
    const { app, alice } = await setup();
    for (const id of ["not-a-uuid", "1", "00000000-0000-0000-0000-00000000000g"]) {
      const patch = await send(app, alice, "PATCH", `${BASE}/${id}`, { name: "x" });
      expect(patch.statusCode, id).toBe(404);
      expect(patch.json().error.code).toBe("not_found");
      const del = await send(app, alice, "DELETE", `${BASE}/${id}`);
      expect(del.statusCode, id).toBe(404);
      expect(del.json().error.code).toBe("not_found");
    }
  });

  it("PUT order applies a permutation, also with ids in upper case", async () => {
    const { app, alice } = await setup();
    const a = await create(app, alice, "a");
    const b = await create(app, alice, "b");
    const c = await create(app, alice, "c");

    const res = await send(app, alice, "PUT", `${BASE}/order`, { ids: [c.id, a.id, b.id] });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ actions: [c, a, b] });
    expect(await listed(app, alice)).toEqual([c, a, b]);

    const upper = await send(app, alice, "PUT", `${BASE}/order`, { ids: [b.id, c.id, a.id].map(id => id.toUpperCase()) });
    expect(upper.statusCode, upper.body).toBe(200);
    expect(upper.json()).toEqual({ actions: [b, c, a] });
    expect(await listed(app, alice)).toEqual([b, c, a]);
  });

  it("PUT order with a missing, extra or repeated id is 409 conflict and changes nothing", async () => {
    const { app, alice, bob } = await setup();
    const a = await create(app, alice, "a");
    const b = await create(app, alice, "b");
    const c = await create(app, alice, "c");
    const bobs = await create(app, bob, "bob's");

    const cases: Array<[string, string[]]> = [
      ["missing", [c.id, a.id]],
      ["extra", [c.id, a.id, b.id, randomUUID()]],
      ["another user's id", [c.id, a.id, b.id, bobs.id]],
      ["another user's id instead of one of mine", [c.id, a.id, bobs.id]],
      ["repeated", [c.id, a.id, a.id]],
      ["empty", []],
    ];
    for (const [label, ids] of cases) {
      const res = await send(app, alice, "PUT", `${BASE}/order`, { ids });
      expect(res.statusCode, label).toBe(409);
      expect(res.json().error.code, label).toBe("conflict");
    }
    expect(await listed(app, alice)).toEqual([a, b, c]);
    expect(await listed(app, bob)).toEqual([bobs]);
  });

  it("PATCH /api/ai/personal-actions/order is 404, PUT /:uuid is not routed", async () => {
    const { app, alice } = await setup();
    const a = await create(app, alice, "a");
    const patch = await send(app, alice, "PATCH", `${BASE}/order`, { name: "x" });
    expect(patch.statusCode).toBe(404);
    expect(patch.json().error.code).toBe("not_found");
    const put = await send(app, alice, "PUT", `${BASE}/${a.id}`, { ids: [a.id] });
    expect(put.statusCode).toBe(404);
    expect(await listed(app, alice)).toEqual([a]);
  });

  it("unknown keys are 400; PATCH with neither field is 400", async () => {
    const { app, alice } = await setup();
    const a = await create(app, alice, "a");
    const badBodies: Array<[string, "POST" | "PATCH" | "PUT", string, unknown]> = [
      ["POST unknown key", "POST", BASE, { name: "n", instruction: "i", position: 0 }],
      ["POST without instruction", "POST", BASE, { name: "n" }],
      ["POST with a number as name", "POST", BASE, { name: 1, instruction: "i" }],
      ["POST with an array as instruction", "POST", BASE, { name: "n", instruction: ["i"] }],
      ["PATCH unknown key", "PATCH", `${BASE}/${a.id}`, { name: "n", position: 3 }],
      ["PATCH with neither field", "PATCH", `${BASE}/${a.id}`, {}],
      ["PATCH with a null name", "PATCH", `${BASE}/${a.id}`, { name: null }],
      ["PUT unknown key", "PUT", `${BASE}/order`, { ids: [a.id], extra: true }],
      ["PUT with a non-UUID id", "PUT", `${BASE}/order`, { ids: ["a"] }],
      ["PUT with more than 20 ids", "PUT", `${BASE}/order`, { ids: Array.from({ length: PERSONAL_AI_ACTIONS_MAX + 1 }, () => a.id) }],
    ];
    for (const [label, method, url, payload] of badBodies) {
      const res = await send(app, alice, method, url, payload);
      expect(res.statusCode, label).toBe(400);
      expect(res.json().error, label).toEqual({ code: "invalid_body", message: "Invalid request body." });
    }

    const nameMessage = "Names must be 1–40 characters, without control characters.";
    const instructionMessage = "Instructions must be 1–500 characters, without control characters other than line breaks and tabs.";
    const refused: Array<[string, "POST" | "PATCH", string, unknown, string]> = [
      ["POST blank name", "POST", BASE, { name: "   ", instruction: "i" }, nameMessage],
      ["POST name with a bidi override", "POST", BASE, { name: "a\u202Eb", instruction: "i" }, nameMessage],
      ["POST name of 41 characters", "POST", BASE, { name: "n".repeat(41), instruction: "i" }, nameMessage],
      ["POST instruction with a form feed", "POST", BASE, { name: "n", instruction: "a\u000Cb" }, instructionMessage],
      ["POST instruction of 501 characters", "POST", BASE, { name: "n", instruction: "i".repeat(501) }, instructionMessage],
      ["PATCH name with NUL", "PATCH", `${BASE}/${a.id}`, { name: "a\u0000b" }, nameMessage],
      ["PATCH blank instruction", "PATCH", `${BASE}/${a.id}`, { instruction: " \n " }, instructionMessage],
    ];
    for (const [label, method, url, payload, message] of refused) {
      const res = await send(app, alice, method, url, payload);
      expect(res.statusCode, label).toBe(400);
      expect(res.json().error, label).toEqual({ code: "invalid_body", message });
    }
    expect(await listed(app, alice)).toEqual([a]);
  });

  it("without a session and with only a Bearer API token the routes answer 401", async () => {
    const { app, db, alice } = await setup();
    const a = await create(app, alice, "a");
    const token = generateAccessToken();
    await db.insert(apiTokens).values({
      userId: alice.id,
      kind: "pat",
      name: "agent",
      scope: "notes:read notes:write",
      accessTokenHash: hashToken(token),
    });
    const requests: Array<["GET" | "POST" | "PATCH" | "DELETE" | "PUT", string, unknown]> = [
      ["GET", BASE, undefined],
      ["POST", BASE, { name: "b", instruction: "x" }],
      ["PATCH", `${BASE}/${a.id}`, { name: "renamed" }],
      ["DELETE", `${BASE}/${a.id}`, undefined],
      ["PUT", `${BASE}/order`, { ids: [a.id] }],
    ];
    for (const [method, url, payload] of requests) {
      const anonymous = await send(app, null, method, url, payload);
      expect(anonymous.statusCode, `${method} ${url} without a session`).toBe(401);
      const bearer = await app.inject({
        method,
        url,
        headers: { authorization: `Bearer ${token}` },
        ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }),
      });
      expect(bearer.statusCode, `${method} ${url} with a token`).toBe(401);
      expect(bearer.json().error.code).toBe("unauthorized");
    }
    expect(await rowsOf(db, alice.id)).toMatchObject([{ id: a.id, name: "a" }]);
  });

  it("a disabled account's session answers 401 and its actions are kept", async () => {
    const { app, db, alice } = await setup();
    await db.insert(personalAiActions).values({ userId: alice.id, name: "kept", instruction: "x", position: 0 });
    await db.update(users).set({ disabledAt: new Date() }).where(eq(users.id, alice.id));
    expect((await send(app, alice, "GET", BASE)).statusCode).toBe(401);
    expect((await send(app, alice, "POST", BASE, { name: "new", instruction: "x" })).statusCode).toBe(401);
    expect((await rowsOf(db, alice.id)).map(r => r.name)).toEqual(["kept"]);
  });

  it("GET is not charged", async () => {
    const { app, alice } = await setup({
      limiters: freshLimiters({ personalAiAction: new FixedWindowLimiter({ limit: 1, windowMs: 60_000 }) }),
    });
    for (let i = 0; i < 3; i++) expect((await send(app, alice, "GET", BASE)).statusCode).toBe(200);
    expect((await send(app, alice, "POST", BASE, { name: "a", instruction: "x" })).statusCode).toBe(201);
    const over = await send(app, alice, "POST", BASE, { name: "b", instruction: "x" });
    expect(over.statusCode).toBe(429);
    expect(over.json().error.code).toBe("too_many_requests");
    expect((await send(app, alice, "GET", BASE)).statusCode).toBe(200);
  });

  it("answers 409 server_busy when the lock isn't free in time, on create and reorder", async () => {
    const { app, db, alice } = await setup({ storageLockTimeoutMs: 300 });
    const busy = { code: "server_busy", message: "The server is busy. Try again in a moment." };
    const holder = await db.$client.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hashtextextended('personal-ai-actions:' || $1::text, 0))", [alice.id]);
      const created = await send(app, alice, "POST", BASE, { name: "busy", instruction: "x" });
      expect(created.statusCode).toBe(409);
      expect(created.json().error).toEqual(busy);
      const reordered = await send(app, alice, "PUT", `${BASE}/order`, { ids: [] });
      expect(reordered.statusCode).toBe(409);
      expect(reordered.json().error).toEqual(busy);
    } finally {
      try {
        await holder.query("rollback");
      } finally {
        holder.release();
      }
    }
    expect(await rowsOf(db, alice.id)).toEqual([]);
    await create(app, alice, "busy");
  });

  it("PUT order with an empty list for a user with no actions is 200 with no actions", async () => {
    const { app, alice } = await setup();
    const res = await send(app, alice, "PUT", `${BASE}/order`, { ids: [] });
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ actions: [] });
  });

  it("the position rewrite with an empty id list resolves and changes nothing", async () => {
    const { app, db, alice } = await setup();
    const a = await create(app, alice, "a");
    const b = await create(app, alice, "b");
    const before = await rowsOf(db, alice.id);
    await expect(db.transaction(tx => writePersonalAiActionPositionsInTx(tx, alice.id, []))).resolves.toBeUndefined();
    expect(await rowsOf(db, alice.id)).toEqual(before);
    expect(await listed(app, alice)).toEqual([a, b]);
  });

  it("deleting the user deletes their actions", async () => {
    const { app, db, alice, bob } = await setup();
    await create(app, alice, "a");
    await create(app, bob, "b");
    await db.delete(users).where(eq(users.id, alice.id));
    expect(await rowsOf(db, alice.id)).toEqual([]);
    expect(await rowsOf(db, bob.id)).toHaveLength(1);
  });

  it("a position rewrite with an id deleted after the check keeps the rest in order", async () => {
    const { app, db, alice } = await setup();
    const a = await create(app, alice, "A");
    const b = await create(app, alice, "B");
    const c = await create(app, alice, "C");
    await db.delete(personalAiActions).where(eq(personalAiActions.id, b.id));
    await expect(db.transaction(tx => writePersonalAiActionPositionsInTx(tx, alice.id, [c.id, b.id, a.id]))).resolves.toBeUndefined();
    expect(await listed(app, alice)).toEqual([c, a]);
  });

  it("the position rewrite leaves another user's rows alone", async () => {
    const { app, db, alice, bob } = await setup();
    const a = await create(app, alice, "a");
    const b = await create(app, alice, "b");
    const bobs1 = await create(app, bob, "b1");
    const bobs2 = await create(app, bob, "b2");
    await db.transaction(tx => writePersonalAiActionPositionsInTx(tx, alice.id, [bobs2.id, b.id, bobs1.id, a.id]));
    expect(await listed(app, alice)).toEqual([b, a]);
    expect(await listed(app, bob)).toEqual([bobs1, bobs2]);
    expect((await rowsOf(db, bob.id)).map(r => r.position)).toEqual([0, 1]);
  });
});
