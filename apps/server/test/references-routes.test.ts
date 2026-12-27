import { randomUUID } from "node:crypto";
import { eq, inArray } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import type { Pool, QueryConfig } from "pg";
import { describe, expect, it } from "vitest";
import { MAX_NOTE_REFERENCES, MAX_SPACE_LINKS } from "@knotebook/shared";
import type { Db } from "../src/db/index.js";
import { noteReferenceEvents, noteReferences, notes, spaceItems } from "../src/db/schema.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { addReferences } from "../src/references/service.js";
import { spaceLockKey } from "../src/storage/space.js";
import { seedTokenForUser } from "./editing-helpers.js";
import { cookieOf, seedGroup, seedNote, seedShare, seedUser } from "./group-helpers.js";
import { buildCollabTestApp, buildTestApp, freshLimiters } from "./helpers.js";
import { filesIn, giveUserQuota, pngOf, QUOTA_BOUNDARY } from "./storage-helpers.js";

type Space = { kind: "user" | "group"; id: string };

function multipart(bytes: Buffer, filename = "a.png", contentType = "image/png"): Buffer {
  return Buffer.concat([
    Buffer.from(`--${QUOTA_BOUNDARY}\r\nContent-Disposition: form-data; name="file"; filename="${filename}"\r\nContent-Type: ${contentType}\r\n\r\n`, "utf-8"),
    bytes,
    Buffer.from(`\r\n--${QUOTA_BOUNDARY}--\r\n`, "utf-8"),
  ]);
}

async function call(app: FastifyInstance, userId: string, method: "GET" | "POST" | "PATCH" | "DELETE", url: string, payload?: unknown): Promise<LightMyRequestResponse> {
  return app.inject({ method, url, cookies: await cookieOf(userId), ...(payload !== undefined ? { payload: payload as Record<string, unknown> } : {}) });
}

async function uploadTo(app: FastifyInstance, userId: string, noteId: string, body: Buffer): Promise<LightMyRequestResponse> {
  return app.inject({
    method: "POST",
    url: `/api/notes/${noteId}/references/files`,
    payload: body,
    headers: { "content-type": `multipart/form-data; boundary=${QUOTA_BOUNDARY}` },
    cookies: await cookieOf(userId),
  });
}

async function seedItem(db: Db, space: Space, item: { fileName: string; mime?: string; size?: number } | { url: string; title?: string | null }): Promise<string> {
  const owner = space.kind === "user" ? { ownerId: space.id } : { groupId: space.id };
  const values = "fileName" in item
    ? { ...owner, kind: "file", fileName: item.fileName, mime: item.mime ?? "image/png", size: item.size ?? 10 }
    : { ...owner, kind: "link", url: item.url, title: item.title ?? null };
  const [r] = await db.insert(spaceItems).values(values).returning({ id: spaceItems.id });
  return r!.id;
}

async function seedRefs(db: Db, noteId: string, ownerId: string, n: number): Promise<void> {
  const links = await db
    .insert(spaceItems)
    .values(Array.from({ length: n }, (_, i) => ({ ownerId, kind: "link", url: `https://filler.example/${randomUUID()}/${i}` })))
    .returning({ id: spaceItems.id });
  await db.insert(noteReferences).values(links.map(l => ({ noteId, targetItemId: l.id, addedBy: ownerId })));
}

const cursorOf = (value: string) => Buffer.from(`${value}|${randomUUID()}`, "utf8").toString("base64url");

describe("GET /api/notes/:id/references", () => {
  it("returns the list with canEdit, isLibraryMember and the note's space; 404 for a missing, malformed or unreadable note", async () => {
    const { app, db } = await buildTestApp();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const note = await seedNote(db, { ownerId: alice.id });
    const target = await seedNote(db, { ownerId: alice.id }, { title: "Target" });
    const file = await seedItem(db, { kind: "user", id: alice.id }, { fileName: "spec.pdf", mime: "application/pdf", size: 42 });
    await db.insert(noteReferences).values([
      { noteId: note.id, targetNoteId: target.id, addedBy: alice.id },
      { noteId: note.id, targetItemId: file, addedBy: alice.id },
    ]);

    const res = await call(app, alice.id, "GET", `/api/notes/${note.id.toUpperCase()}/references`);
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json();
    expect(body).toMatchObject({ canEdit: true, isLibraryMember: true, space: { kind: "user", id: alice.id } });
    expect(body.references).toEqual([
      expect.objectContaining({ kind: "note", accessible: true, noteId: target.id, title: "Target" }),
      expect.objectContaining({ kind: "file", accessible: true, itemId: file, fileName: "spec.pdf", mime: "application/pdf", size: 42 }),
    ]);

    const bodies = [];
    for (const url of [`/api/notes/${randomUUID()}/references`, "/api/notes/not-a-uuid/references", `/api/notes/${note.id}/references`]) {
      const r = await call(app, bob.id, "GET", url);
      expect(r.statusCode, url).toBe(404);
      bodies.push(r.body);
    }
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0]!)).toEqual({ error: { code: "not_found", message: "No note with that id." } });
    expect((await app.inject({ method: "GET", url: `/api/notes/${note.id}/references` })).statusCode).toBe(401);
  });
});

describe("POST /api/notes/:id/references", () => {
  it("adds note and item targets and answers 201 with the new and already present references; bad bodies are 400; other-space targets 404", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    const n1 = await seedNote(db, { ownerId: alice.id }, { title: "One" });
    const n2 = await seedNote(db, { ownerId: alice.id }, { title: "Two" });
    const link = await seedItem(db, { kind: "user", id: alice.id }, { url: "https://a.example/", title: "A" });
    const url = `/api/notes/${note.id}/references`;

    const first = await call(app, alice.id, "POST", url, { targets: [{ kind: "note", noteId: n1.id }, { kind: "item", itemId: link }] });
    expect(first.statusCode, first.body).toBe(201);
    expect(first.json().references).toEqual([
      expect.objectContaining({ kind: "note", noteId: n1.id, title: "One" }),
      expect.objectContaining({ kind: "link", itemId: link, url: "https://a.example/", title: "A" }),
    ]);

    const second = await call(app, alice.id, "POST", url, { targets: [{ kind: "note", noteId: n2.id }, { kind: "note", noteId: n1.id }] });
    expect(second.statusCode).toBe(201);
    expect(second.json().references.map((r: { noteId: string }) => r.noteId)).toEqual([n2.id, n1.id]);
    expect(await db.select().from(noteReferences).where(eq(noteReferences.noteId, note.id))).toHaveLength(3);

    const tooMany = Array.from({ length: 51 }, () => ({ kind: "note", noteId: randomUUID() }));
    for (const bad of [{}, { targets: [] }, { targets: tooMany }, { targets: [{ kind: "file", itemId: link }] }, { targets: [{ kind: "note", noteId: n1.id, x: 1 }] }, { targets: [], extra: true }]) {
      const res = await call(app, alice.id, "POST", url, bad);
      expect(res.statusCode, JSON.stringify(bad)).toBe(400);
      expect(res.json().error.code).toBe("invalid_body");
    }

    const bob = await seedUser(db);
    const foreign = await seedNote(db, { ownerId: bob.id });
    for (const noteId of [foreign.id, randomUUID(), "nope"]) {
      const res = await call(app, alice.id, "POST", url, { targets: [{ kind: "note", noteId }] });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual({ error: { code: "not_found", message: "No note with that id." } });
    }
  });

  it("POST with the same target twice (upper and lower case id) returns 201 with one reference", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    const target = await seedNote(db, { ownerId: alice.id });

    const res = await call(app, alice.id, "POST", `/api/notes/${note.id}/references`, {
      targets: [{ kind: "note", noteId: target.id.toUpperCase() }, { kind: "note", noteId: target.id }],
    });
    expect(res.statusCode, res.body).toBe(201);
    expect(res.json().references).toEqual([expect.objectContaining({ kind: "note", noteId: target.id })]);
    expect(await db.select().from(noteReferences).where(eq(noteReferences.noteId, note.id))).toHaveLength(1);
    expect(await db.select().from(noteReferenceEvents).where(eq(noteReferenceEvents.noteId, note.id))).toHaveLength(1);
  });
});

describe("DELETE /api/notes/:id/references/:refId", () => {
  it("removes the reference and keeps the item (204); an unknown or malformed reference id is 404", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    const link = await seedItem(db, { kind: "user", id: alice.id }, { url: "https://a.example/" });
    const [ref] = await db.insert(noteReferences).values({ noteId: note.id, targetItemId: link, addedBy: alice.id }).returning({ id: noteReferences.id });

    const res = await call(app, alice.id, "DELETE", `/api/notes/${note.id}/references/${ref!.id.toUpperCase()}`);
    expect(res.statusCode, res.body).toBe(204);
    expect(await db.select().from(noteReferences).where(eq(noteReferences.noteId, note.id))).toEqual([]);
    expect(await db.select().from(spaceItems).where(eq(spaceItems.id, link))).toHaveLength(1);

    for (const id of [ref!.id, "x"]) {
      const again = await call(app, alice.id, "DELETE", `/api/notes/${note.id}/references/${id}`);
      expect(again.statusCode).toBe(404);
      expect(again.json()).toEqual({ error: { code: "not_found", message: "No reference with that id." } });
    }
  });
});

describe("note references: roles and rate limits", () => {
  it("viewer gets 403 on every write, 200 on reads", async () => {
    const { app, db } = await buildTestApp();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const note = await seedNote(db, { ownerId: alice.id });
    const target = await seedNote(db, { ownerId: alice.id });
    const [ref] = await db.insert(noteReferences).values({ noteId: note.id, targetNoteId: target.id, addedBy: alice.id }).returning({ id: noteReferences.id });
    await seedShare(db, note.id, bob.id, "viewer");
    const base = `/api/notes/${note.id}/references`;

    const read = await call(app, bob.id, "GET", base);
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({ canEdit: false, isLibraryMember: false });
    expect((await call(app, bob.id, "GET", `${base}/events`)).statusCode).toBe(200);

    const writes: Array<Promise<LightMyRequestResponse>> = [
      call(app, bob.id, "POST", base, { targets: [{ kind: "note", noteId: target.id }] }),
      call(app, bob.id, "DELETE", `${base}/${ref!.id}`),
      call(app, bob.id, "POST", `${base}/links`, { url: "https://a.example/" }),
      call(app, bob.id, "GET", `${base}/candidates`),
    ];
    for (const res of await Promise.all(writes)) {
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: { code: "forbidden", message: "You don't have edit access to this note." } });
    }
    const up = await uploadTo(app, bob.id, note.id, multipart(pngOf(20)));
    expect(up.statusCode).toBe(403);
    expect(up.headers.connection).toBe("close");
    expect(await db.select().from(noteReferences).where(eq(noteReferences.noteId, note.id))).toHaveLength(1);
  });

  it("reads count against contentRead, writes against edit and uploads against upload; 404s don't consume", async () => {
    const one = () => new FixedWindowLimiter({ limit: 1, windowMs: 60_000 });
    const { app, db } = await buildTestApp({ limiters: freshLimiters({ contentRead: one(), edit: one(), upload: one() }) });
    const alice = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    const base = `/api/notes/${note.id}/references`;

    expect((await call(app, alice.id, "GET", `/api/notes/${randomUUID()}/references`)).statusCode).toBe(404);
    expect((await call(app, alice.id, "GET", base)).statusCode).toBe(200);
    const read = await call(app, alice.id, "GET", `${base}/events`);
    expect(read.statusCode).toBe(429);
    expect(read.json().error.code).toBe("too_many_requests");

    expect((await call(app, alice.id, "POST", `${base}/links`, { url: "https://a.example/" })).statusCode).toBe(201);
    expect((await call(app, alice.id, "POST", base, { targets: [{ kind: "note", noteId: randomUUID() }] })).statusCode).toBe(429);

    expect((await uploadTo(app, alice.id, note.id, multipart(pngOf(20)))).statusCode).toBe(201);
    const up = await uploadTo(app, alice.id, note.id, multipart(pngOf(20)));
    expect(up.statusCode).toBe(429);
    expect(up.headers.connection).toBe("close");
  });
});

describe("POST /api/notes/:id/references/links", () => {
  it("links endpoint normalizes and rejects javascript: and credentials", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    const url = `/api/notes/${note.id}/references/links`;

    const created = await call(app, alice.id, "POST", url, { url: "  HTTPS://Example.COM:443  ", title: "  Example  " });
    expect(created.statusCode, created.body).toBe(201);
    const body = created.json();
    expect(body).toEqual({
      reference: { id: expect.any(String), kind: "link", accessible: true, itemId: expect.any(String), url: "https://example.com/", title: "Example" },
      created: true,
      alreadyReferenced: false,
    });

    const again = await call(app, alice.id, "POST", url, { url: "https://example.com", title: "Other" });
    expect(again.statusCode).toBe(200);
    expect(again.json()).toEqual({ ...body, created: false, alreadyReferenced: true });

    const cases: Array<[unknown, string, string]> = [
      [{ url: "javascript:alert(1)" }, "invalid_url", "Only http and https links can be added."],
      [{ url: "https://user:pass@example.com/" }, "invalid_url", "Links can't contain a user name or password."],
      [{ url: "not a url" }, "invalid_url", "That isn't a valid web address."],
      [{ url: `https://example.com/${"a".repeat(2000)}` }, "invalid_url", "Links can be at most 2,000 characters."],
      [{ url: "https://example.com/t", title: "t".repeat(201) }, "invalid_title", "Link titles can be at most 200 characters and can't contain NUL or unpaired surrogate characters."],
      [{ url: "https://example.com/t", title: "a\u0000b" }, "invalid_title", "Link titles can be at most 200 characters and can't contain NUL or unpaired surrogate characters."],
      [{ url: 5 }, "invalid_body", "Invalid request body."],
      [{ url: "https://example.com/", extra: 1 }, "invalid_body", "Invalid request body."],
    ];
    for (const [payload, code, message] of cases) {
      const res = await call(app, alice.id, "POST", url, payload);
      expect(res.statusCode, JSON.stringify(payload)).toBe(400);
      expect(res.json()).toEqual({ error: { code, message } });
    }

    const blank = await call(app, alice.id, "POST", url, { url: "https://example.com/blank", title: "   " });
    expect(blank.statusCode).toBe(201);
    expect(blank.json().reference.title).toBeNull();
    expect(await db.select().from(spaceItems).where(eq(spaceItems.ownerId, alice.id))).toHaveLength(2);
  });

  it("limit errors carry the number and the fix in the message", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const full = await seedNote(db, { ownerId: alice.id });
    await seedRefs(db, full.id, alice.id, MAX_NOTE_REFERENCES);
    const target = await seedNote(db, { ownerId: alice.id });

    for (const res of [
      await call(app, alice.id, "POST", `/api/notes/${full.id}/references`, { targets: [{ kind: "note", noteId: target.id }] }),
      await call(app, alice.id, "POST", `/api/notes/${full.id}/references/links`, { url: "https://new.example/" }),
    ]) {
      expect(res.statusCode).toBe(409);
      expect(res.json().error.code).toBe("reference_limit_reached");
      expect(res.json().error.message).toContain("200");
      expect(res.json().error.message).toContain("Remove one");
    }

    const bob = await seedUser(db);
    const note = await seedNote(db, { ownerId: bob.id });
    await db.insert(spaceItems).values(Array.from({ length: MAX_SPACE_LINKS }, (_, i) => ({ ownerId: bob.id, kind: "link", url: `https://bulk.example/${i}` })));
    const res = await call(app, bob.id, "POST", `/api/notes/${note.id}/references/links`, { url: "https://one-more.example/" });
    expect(res.statusCode).toBe(409);
    expect(res.json().error.code).toBe("link_limit_reached");
    expect(res.json().error.message).toContain("10,000");
    expect(res.json().error.message).toContain("Remove one");
  });

  it("answers 409 server_busy when the space lock isn't free in time", async () => {
    const { app, db } = await buildTestApp({ storageLockTimeoutMs: 100 });
    const alice = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    const holder = await db.$client.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hashtextextended($1::text, 0))", [spaceLockKey({ kind: "user", id: alice.id })]);
      const res = await call(app, alice.id, "POST", `/api/notes/${note.id}/references/links`, { url: "https://a.example/" });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual({ error: { code: "server_busy", message: "The server is busy. Try again in a moment." } });
    } finally {
      await holder.query("rollback");
      holder.release();
    }
    expect(await db.select().from(spaceItems).where(eq(spaceItems.ownerId, alice.id))).toEqual([]);
  });
});

describe("POST /api/notes/:id/references/files", () => {
  it("stores the file in the note's space, references it and answers 201 with the item and reference", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const note = await seedNote(db, { ownerId: alice.id });
    await seedShare(db, note.id, bob.id, "editor");

    const res = await uploadTo(app, bob.id, note.id.toUpperCase(), multipart(pngOf(30), "photo.png"));
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json();
    expect(body).toEqual({
      item: { id: expect.any(String), kind: "file", fileName: "photo.png", mime: "image/png", size: 30, createdAt: expect.any(String), createdByHandle: bob.handle, canDelete: false },
      reference: { id: expect.any(String) },
    });
    const [item] = await db.select().from(spaceItems).where(eq(spaceItems.id, body.item.id));
    expect(item).toMatchObject({ ownerId: alice.id, groupId: null, createdBy: bob.id });
    expect(await filesIn(uploadsDir)).toEqual([body.item.id]);
    const [ref] = await db.select().from(noteReferences).where(eq(noteReferences.noteId, note.id));
    expect(ref).toMatchObject({ id: body.reference.id, targetItemId: body.item.id, addedBy: bob.id });
  });

  it("files upload refuses at 200 references before reading the body (connection: close)", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const alice = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    await seedRefs(db, note.id, alice.id, MAX_NOTE_REFERENCES);

    const res = await uploadTo(app, alice.id, note.id, multipart(pngOf(20)));
    expect(res.statusCode).toBe(409);
    expect(res.headers.connection).toBe("close");
    expect(res.json().error).toEqual({ code: "reference_limit_reached", message: "This note already has 200 references. Remove one before adding another." });
    expect(await filesIn(uploadsDir)).toEqual([]);
    expect(await db.select().from(spaceItems).where(eq(spaceItems.kind, "file"))).toEqual([]);
  });

  it("404 for an unreadable note closes the connection", async () => {
    const { app, db } = await buildTestApp();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const note = await seedNote(db, { ownerId: alice.id });
    for (const id of [note.id, "x", randomUUID()]) {
      const res = await uploadTo(app, bob.id, id, multipart(pngOf(20)));
      expect(res.statusCode).toBe(404);
      expect(res.headers.connection).toBe("close");
    }
  });

  it("refused and failed uploads leave no temp file and no final file", async () => {
    let handOver: (() => Promise<unknown>) | null = null;
    const built = await buildTestApp({
      // The note changes hands between receiving the file and the insert transaction.
      groupTestHook: async point => { if (point === "upload-received") await handOver?.(); },
    });
    const { app, db, uploadsDir } = built;
    const [alice, carol] = await Promise.all([seedUser(db), seedUser(db)]);
    const admin = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });

    const unsupported = await uploadTo(app, alice.id, note.id, multipart(Buffer.alloc(300, 0x01), "a.bin", "application/octet-stream"));
    expect(unsupported.statusCode).toBe(415);

    await built.siteLimits.update(admin.id, { uploadMaxBytes: 1_048_576 });
    const tooLarge = await uploadTo(app, alice.id, note.id, multipart(pngOf(1_048_577)));
    expect(tooLarge.statusCode).toBe(413);
    expect(tooLarge.headers.connection).toBe("close");

    await giveUserQuota(db, alice.id, 100);
    const noRoom = await uploadTo(app, alice.id, note.id, multipart(pngOf(500)));
    expect(noRoom.statusCode).toBe(409);
    expect(noRoom.json().error.code).toBe("storage_quota_exceeded");
    await giveUserQuota(db, alice.id, null);

    handOver = () => db.update(notes).set({ ownerId: carol.id }).where(eq(notes.id, note.id));
    const lost = await uploadTo(app, alice.id, note.id, multipart(pngOf(20)));
    expect(lost.statusCode).toBe(404);

    expect(await filesIn(uploadsDir)).toEqual([]);
    expect(await db.select().from(spaceItems)).toEqual([]);
    expect(await db.select().from(noteReferences)).toEqual([]);
  }, 20_000);
});

describe("GET /api/notes/:id/references/candidates", () => {
  it("lists same-space notes the editor can read with a referenced flag; viewers 403; unreadable 404; bad query 400", async () => {
    const { app, db } = await buildTestApp();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const note = await seedNote(db, { ownerId: alice.id });
    const a = await seedNote(db, { ownerId: alice.id }, { title: "Alpha plan" });
    const b = await seedNote(db, { ownerId: alice.id }, { title: "Beta plan" });
    await seedNote(db, { ownerId: bob.id }, { title: "Bob plan" });
    await db.insert(noteReferences).values({ noteId: note.id, targetNoteId: a.id, addedBy: alice.id });

    const res = await call(app, alice.id, "GET", `/api/notes/${note.id}/references/candidates?q=plan&limit=10`);
    expect(res.statusCode, res.body).toBe(200);
    const byTitle = Object.fromEntries(res.json().notes.map((n: { title: string; referenced: boolean }) => [n.title, n.referenced]));
    expect(byTitle).toEqual({ "Alpha plan": true, "Beta plan": false });
    expect(res.json().notes.find((n: { id: string }) => n.id === b.id)).toEqual({ id: b.id, title: "Beta plan", path: expect.any(String), referenced: false });

    for (const q of ["limit=0", "limit=51", "limit=x", "q=a%00b", "other=1"]) {
      expect((await call(app, alice.id, "GET", `/api/notes/${note.id}/references/candidates?${q}`)).statusCode, q).toBe(400);
    }
    expect((await call(app, bob.id, "GET", `/api/notes/${note.id}/references/candidates`)).statusCode).toBe(404);
  });
});

describe("GET /api/notes/:id/references/events", () => {
  it("pages newest first; unreadable is 404; malformed and forged cursors are 400", async () => {
    const { app, db } = await buildTestApp();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const note = await seedNote(db, { ownerId: alice.id });
    const targets = await Promise.all(Array.from({ length: 51 }, () => seedNote(db, { ownerId: alice.id })));
    for (const batch of [targets.slice(0, 50), targets.slice(50)]) {
      const res = await call(app, alice.id, "POST", `/api/notes/${note.id}/references`, { targets: batch.map(t => ({ kind: "note", noteId: t.id })) });
      expect(res.statusCode).toBe(201);
    }
    const base = `/api/notes/${note.id}/references/events`;

    const first = await call(app, alice.id, "GET", base);
    expect(first.statusCode).toBe(200);
    const page1 = first.json();
    expect(page1.events).toHaveLength(50);
    expect(page1.events[0]).toMatchObject({ action: "add", source: "web", byHandle: alice.handle, target: { kind: "note", state: "visible", id: targets[50]!.id } });
    const second = await call(app, alice.id, "GET", `${base}?cursor=${page1.nextCursor}`);
    expect(second.json()).toMatchObject({ events: [expect.any(Object)], nextCursor: null });
    const seen = [...page1.events, ...second.json().events].map((e: { target: { id: string } }) => e.target.id);
    expect(new Set(seen)).toEqual(new Set(targets.map(t => t.id)));

    expect((await call(app, bob.id, "GET", base)).statusCode).toBe(404);
    for (const cursor of ["%%%", cursorOf("yesterday"), cursorOf("2026-13-45 99:99:99"), cursorOf("2026-02-30 00:00:00"), cursorOf("2026-01-01 00:00:00+99:99")]) {
      const res = await call(app, alice.id, "GET", `${base}?cursor=${encodeURIComponent(cursor)}`);
      expect(res.statusCode, cursor).toBe(400);
      expect(res.json()).toEqual({ error: { code: "invalid_body", message: "The cursor is invalid. Start again from the first page." } });
    }
    expect((await call(app, alice.id, "GET", `${base}?other=1`)).statusCode).toBe(400);
  });
});

describe("GET /api/notes/:id/references/events after an author's account was deleted", () => {
  it("their changes stay in the log with an empty handle and no avatar, and paging still reaches every change", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    const targets = await Promise.all(Array.from({ length: 51 }, () => seedNote(db, { ownerId: alice.id })));
    for (const batch of [targets.slice(0, 50), targets.slice(50)]) {
      expect((await call(app, alice.id, "POST", `/api/notes/${note.id}/references`, { targets: batch.map(t => ({ kind: "note", noteId: t.id })) })).statusCode).toBe(201);
    }
    const all = await db.select({ id: noteReferenceEvents.id, targetId: noteReferenceEvents.targetId }).from(noteReferenceEvents).where(eq(noteReferenceEvents.noteId, note.id));
    // The deletion flow empties `user_id` (ON DELETE SET NULL); set directly so this doesn't depend on that flow.
    const anonymous = new Set(all.filter((_, i) => i % 2 === 0).map(e => e.id));
    await db.update(noteReferenceEvents).set({ userId: null }).where(inArray(noteReferenceEvents.id, [...anonymous]));

    const base = `/api/notes/${note.id}/references/events`;
    const page1 = (await call(app, alice.id, "GET", base)).json();
    expect(page1.events).toHaveLength(50);
    const page2 = (await call(app, alice.id, "GET", `${base}?cursor=${page1.nextCursor}`)).json();
    expect(page2.nextCursor).toBeNull();
    const events = [...page1.events, ...page2.events] as Array<{ id: string; byHandle: string; avatar: unknown; target: { id: string } }>;
    expect(events.map(e => e.id).sort()).toEqual(all.map(e => e.id).sort());
    for (const e of events) {
      expect({ byHandle: e.byHandle, avatar: e.avatar }, e.id).toEqual(anonymous.has(e.id) ? { byHandle: "", avatar: null } : { byHandle: alice.handle, avatar: null });
    }
  });
});

describe("references after a move to another space", () => {
  it("after a move, bob's GET has no file name, title, url or item id anywhere in the body", async () => {
    const { app, db } = await buildTestApp();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }, { userId: bob.id, role: "member" }]);
    const note = await seedNote(db, { ownerId: alice.id });
    const create = (payload: unknown) => call(app, alice.id, "POST", `/api/notes/${note.id}/references/links`, payload);
    const link = (await create({ url: "https://private.example/path", title: "Private title" })).json().reference;
    const file = (await uploadTo(app, alice.id, note.id, multipart(pngOf(20), "secret-plan.png"))).json().item;

    await db.update(notes).set({ ownerId: null, groupId: g.id }).where(eq(notes.id, note.id));
    const list = await call(app, bob.id, "GET", `/api/notes/${note.id}/references`);
    expect(list.statusCode).toBe(200);
    expect(list.json().references.map((r: { kind: string; accessible: boolean }) => [r.kind, r.accessible])).toEqual([["file", false], ["link", false]]);
    const events = await call(app, bob.id, "GET", `/api/notes/${note.id}/references/events`);
    expect(events.statusCode).toBe(200);
    expect(events.json().events.map((e: { target: { state: string } }) => e.target.state)).toEqual(["inaccessible", "inaccessible"]);
    for (const json of [list.body, events.body]) {
      for (const secret of [file.id, link.itemId, "secret-plan", "private.example", "Private title"]) expect(json).not.toContain(secret);
    }
    expect(await call(app, alice.id, "GET", `/api/notes/${note.id}/references`).then(r => r.body)).toContain("secret-plan.png");
  });
});

describe("CSRF hook on the space file upload routes", () => {
  it("a JSON body is 415 and a foreign Origin is 403 on all three upload routes", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const alice = await seedUser(db);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }]);
    const note = await seedNote(db, { ownerId: alice.id });
    for (const url of [`/api/notes/${note.id}/references/files`, "/api/spaces/me/items/files", `/api/spaces/groups/${g.id}/items/files`]) {
      const json = await app.inject({ method: "POST", url, payload: "{}", headers: { "content-type": "application/json" }, cookies: await cookieOf(alice.id) });
      expect(json.statusCode, url).toBe(415);
      const foreign = await app.inject({
        method: "POST",
        url,
        payload: multipart(pngOf(20)),
        headers: { "content-type": `multipart/form-data; boundary=${QUOTA_BOUNDARY}`, origin: "https://evil.example.com", host: "localhost:3000" },
        cookies: await cookieOf(alice.id),
      });
      expect(foreign.statusCode, url).toBe(403);
      expect(foreign.json().error.message).toBe("Origin check failed: the request's Origin doesn't match its Host.");
    }
    expect(await filesIn(uploadsDir)).toEqual([]);
  });
});

/**
 * Deletes the note right before the route reads the note's space, after its access check has passed: the window a purge can land in.
 * `fired()` tells the test the window was actually hit, so a changed query can't turn the test into a silent pass.
 */
function purgeBeforeNoteSpaceRead(pool: Pool, noteId: string): { fired: () => boolean } {
  const original = pool.query.bind(pool) as (q: string | QueryConfig, values?: unknown[]) => Promise<unknown>;
  let fired = false;
  (pool as unknown as { query: typeof original }).query = async (q, values) => {
    const text = typeof q === "string" ? q : q.text;
    if (!fired && /^select "owner_id", "group_id" from "notes" where "notes"\."id" = \$1 limit \$2$/.test(text) && values?.[0] === noteId) {
      fired = true;
      await original("delete from notes where id = $1", [noteId]);
    }
    return original(q, values);
  };
  return { fired: () => fired };
}

describe("a note purged after the access check", () => {
  it("the list, candidates and change log answer 404 like a missing note, not 500", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    for (const path of ["references", "references/candidates", "references/events"]) {
      const note = await seedNote(db, { ownerId: alice.id });
      const race = purgeBeforeNoteSpaceRead(db.$client, note.id);
      const res = await call(app, alice.id, "GET", `/api/notes/${note.id}/${path}`);
      expect(race.fired(), path).toBe(true);
      expect(res.statusCode, path).toBe(404);
      expect(res.json(), path).toEqual({ error: { code: "not_found", message: "No note with that id." } });
    }
  });

  it("GET /api/notes/:id/edits with agent reference changes answers 404, not 500", async () => {
    const ctx = await buildCollabTestApp();
    const alice = await seedUser(ctx.db);
    const note = await seedNote(ctx.db, { ownerId: alice.id });
    const target = await seedNote(ctx.db, { ownerId: alice.id });
    const { tokenId } = await seedTokenForUser(ctx.db, alice.id, "notes:read notes:write", "helper");
    const added = await addReferences(
      { db: ctx.db, storageLockTimeoutMs: 5000 },
      { noteId: note.id, actor: { userId: alice.id, tokenId, agentLabel: "helper", source: "mcp" }, targets: [{ kind: "note", noteId: target.id }] },
    );
    expect(added.ok).toBe(true);
    const race = purgeBeforeNoteSpaceRead(ctx.db.$client, note.id);
    const res = await ctx.app.inject({ method: "GET", url: `/api/notes/${note.id}/edits`, cookies: await cookieOf(alice.id) });
    expect(race.fired()).toBe(true);
    expect(res.statusCode, res.body).toBe(404);
    expect(res.json()).toEqual({ error: { code: "not_found", message: "No note with that id." } });
  });
});
