import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { Pool } from "pg";
import { describe, expect, it } from "vitest";
import { MAX_SPACE_LINKS } from "@knotebook/shared";
import { createDb, type Db } from "../src/db/index.js";
import { noteReferences, spaceItems } from "../src/db/schema.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { uploadFilePath } from "../src/uploads/service.js";
import { extractionScene, insertLibraryFile, seedItemExtraction, type SeedRow } from "./extraction-helpers.js";
import { cookieOf, seedGroup, seedNote, seedRole, seedShare, seedUser, setMemberRole } from "./group-helpers.js";
import { buildTestApp, freshDb, freshLimiters } from "./helpers.js";
import { filesIn, pngOf, QUOTA_BOUNDARY } from "./storage-helpers.js";
import { markTrashed } from "./trash-helpers.js";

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

async function upload(app: FastifyInstance, userId: string, url: string, body: Buffer): Promise<LightMyRequestResponse> {
  return app.inject({ method: "POST", url, payload: body, headers: { "content-type": `multipart/form-data; boundary=${QUOTA_BOUNDARY}` }, cookies: await cookieOf(userId) });
}

async function seedItem(
  db: Db,
  space: Space,
  item: ({ fileName: string; mime?: string; size?: number } | { url: string; title?: string | null }) & { createdBy?: string },
): Promise<string> {
  const owner = space.kind === "user" ? { ownerId: space.id } : { groupId: space.id };
  const values = "fileName" in item
    ? { ...owner, kind: "file", fileName: item.fileName, mime: item.mime ?? "image/png", size: item.size ?? 10, createdBy: item.createdBy ?? null }
    : { ...owner, kind: "link", url: item.url, title: item.title ?? null, createdBy: item.createdBy ?? null };
  const [r] = await db.insert(spaceItems).values(values).returning({ id: spaceItems.id });
  return r!.id;
}

const cursorOf = (value: string) => Buffer.from(`${value}|${randomUUID()}`, "utf8").toString("base64url");
const ids = (res: LightMyRequestResponse): string[] => res.json().items.map((i: { id: string }) => i.id);

/** Follows `nextCursor` to the end; a cursor chain that doesn't end fails instead of hanging. */
async function allPages(app: FastifyInstance, userId: string, url: (cursor: string | null) => string): Promise<Array<Record<string, unknown>>> {
  const pages = [];
  let cursor: string | null = null;
  for (let i = 0; i < 20; i++) {
    const res = await call(app, userId, "GET", url(cursor));
    expect(res.statusCode, res.body).toBe(200);
    const body = res.json() as Record<string, unknown>;
    pages.push(body);
    expect(body.nextCursor, "nextCursor").toBeDefined();
    cursor = body.nextCursor as string | null;
    if (cursor === null) return pages;
  }
  throw new Error("more than 20 pages");
}

/** alice: built-in member (library member, no delete); bob: group admin; carol: read-only role; dave: outsider. */
async function groupScene(db: Db) {
  const [alice, bob, carol, dave] = await Promise.all([seedUser(db), seedUser(db), seedUser(db), seedUser(db)]);
  const g = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }, { userId: bob.id, role: "admin" }, { userId: carol.id, role: "member" }]);
  await setMemberRole(db, g.id, carol.id, await seedRole(db, g.id, "reader", { canRead: true }));
  return { alice, bob, carol, dave, g, space: { kind: "group", id: g.id } as Space };
}

describe("GET /api/spaces/…/items", () => {
  it("library members list files and links with filters and pages; a group member without a library role gets 403; others 404", async () => {
    const { app, db } = await buildTestApp();
    const { alice, carol, dave, g, space } = await groupScene(db);
    const doc = await seedItem(db, space, { fileName: "Spec.pdf", mime: "application/pdf", size: 300, createdBy: alice.id });
    const img = await seedItem(db, space, { fileName: "photo.png", size: 100 });
    const linkA = await seedItem(db, space, { url: "https://a.example/", title: "Alpha" });
    const linkB = await seedItem(db, space, { url: "https://b.example/", title: "Beta" });
    const base = `/api/spaces/groups/${g.id}/items`;

    const files = await call(app, alice.id, "GET", `${base}?kind=file&sort=size`);
    expect(files.statusCode, files.body).toBe(200);
    expect(ids(files)).toEqual([doc, img]);
    expect(files.json().items[0]).toEqual({
      id: doc, kind: "file", fileName: "Spec.pdf", mime: "application/pdf", size: 300, createdAt: expect.any(String), createdByHandle: alice.handle, canDelete: false,
    });
    expect(ids(await call(app, alice.id, "GET", `${base}?kind=file&type=image`))).toEqual([img]);
    expect(ids(await call(app, alice.id, "GET", `${base}?kind=file&q=spec`))).toEqual([doc]);
    expect(ids(await call(app, alice.id, "GET", `${base}?kind=link&sort=title`))).toEqual([linkA, linkB]);

    const page1 = await call(app, alice.id, "GET", `${base}?kind=link&sort=title&limit=1`);
    expect(ids(page1)).toEqual([linkA]);
    const page2 = await call(app, alice.id, "GET", `${base}?kind=link&sort=title&limit=1&cursor=${page1.json().nextCursor}`);
    expect(page2.json()).toMatchObject({ items: [expect.objectContaining({ id: linkB })], nextCursor: null });

    for (const q of ["", "kind=folder", "kind=file&sort=name", "kind=file&limit=0", "kind=file&limit=101", "kind=file&q=a%00b", "kind=file&x=1"]) {
      const res = await call(app, alice.id, "GET", `${base}?${q}`);
      expect(res.statusCode, q).toBe(400);
      expect(res.json().error.code).toBe("invalid_body");
    }

    const reader = await call(app, carol.id, "GET", `${base}?kind=file`);
    expect(reader.statusCode).toBe(403);
    expect(reader.json()).toEqual({ error: { code: "forbidden", message: "Your role in this group can't use its library." } });
    const outsider = await call(app, dave.id, "GET", `${base}?kind=file`);
    expect(outsider.statusCode).toBe(404);
    expect(outsider.json()).toEqual({ error: { code: "not_found", message: "No group with that id." } });

    const own = await seedItem(db, { kind: "user", id: dave.id }, { url: "https://dave.example/" });
    expect(ids(await call(app, dave.id, "GET", "/api/spaces/me/items?kind=link"))).toEqual([own]);
    expect(ids(await call(app, alice.id, "GET", "/api/spaces/me/items?kind=link"))).toEqual([]);
  });

  it("forged cursors that pass the format check but fail the cast are 400, not 500", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const base = "/api/spaces/me/items?kind=file";
    const cases: Array<[string, string]> = [
      ["size", cursorOf("99999999999999999999")],
      ["created", cursorOf("2026-13-45 99:99:99")],
      ["created", cursorOf("2026-02-30 00:00:00")],
      ["created", cursorOf("2026-01-01 00:00:00+99:99")],
      ["size", cursorOf("-1")],
      ["created", "%%%"],
    ];
    for (const [sort, cursor] of cases) {
      const res = await call(app, alice.id, "GET", `${base}&sort=${sort}&cursor=${encodeURIComponent(cursor)}`);
      expect(res.statusCode, `${sort} ${cursor}`).toBe(400);
      expect(res.json()).toEqual({ error: { code: "invalid_body", message: "The cursor is invalid. Start again from the first page." } });
    }
  });

  it("referencedBy lists the items a readable note references; a malformed or unreadable note is 404", async () => {
    const { app, db } = await buildTestApp();
    const { alice, g, space } = await groupScene(db);
    const a = await seedItem(db, space, { url: "https://a.example/" });
    await seedItem(db, space, { url: "https://b.example/" });
    const groupNote = await seedNote(db, { groupId: g.id });
    await db.insert(noteReferences).values({ noteId: groupNote.id, targetItemId: a, addedBy: alice.id });
    const base = `/api/spaces/groups/${g.id}/items?kind=link`;

    expect(ids(await call(app, alice.id, "GET", `${base}&referencedBy=${groupNote.id.toUpperCase()}`))).toEqual([a]);

    // A personal note of someone else that references the same item must not reveal that it does.
    const eve = await seedUser(db);
    const hidden = await seedNote(db, { ownerId: eve.id });
    await db.insert(noteReferences).values({ noteId: hidden.id, targetItemId: a, addedBy: eve.id });
    const bodies = [];
    for (const noteId of [hidden.id, "not-a-uuid", randomUUID()]) {
      const res = await call(app, alice.id, "GET", `${base}&referencedBy=${noteId}`);
      expect(res.statusCode, noteId).toBe(404);
      bodies.push(res.body);
    }
    expect(new Set(bodies).size).toBe(1);
    expect(JSON.parse(bodies[0]!)).toEqual({ error: { code: "not_found", message: "No note with that id." } });
  });
});

describe("GET /api/spaces/…/items?text=unread", () => {
  const PAGE = { number: 1, source: "text_layer" } as const;
  const FAILED: SeedRow = { status: "failed", errorCode: "encrypted" };
  /** Every state a stored row can be in, by whether its text was read in full. */
  const ROWS: Array<[name: string, unread: boolean, row: SeedRow | null, mime?: string]> = [
    ["never read yet", false, null],
    ["a type that isn't read", false, null, "image/png"],
    ["pending", false, { status: "pending" }],
    ["done", false, { status: "done", segments: [PAGE] }],
    ["done, with the code of a later failed retry", false, { status: "done", segments: [PAGE], errorCode: "timeout" }],
    ["unsupported", false, { status: "unsupported", errorCode: "unsupported_type" }],
    ["done without any text", true, { status: "done", segments: [{ number: 1, source: "none" }] }],
    ["failed", true, FAILED],
    ["too large", true, { status: "failed", errorCode: "too_large" }],
    ["partial at the page limit", true, { status: "partial", segments: [PAGE], pageCount: 9, truncatedReason: "max_pages" }],
    ["partial, stopped", true, { status: "partial", segments: [PAGE], pageCount: 9 }],
    ["partial, a page without text", true, { status: "partial", segments: [PAGE, { number: 2, source: "none" }], pageCount: 2 }],
    ["partial without any text", true, { status: "partial", segments: [{ number: 1, source: "none" }], pageCount: 1 }],
  ];

  async function scene() {
    const s = await extractionScene();
    await s.service.health()!.checkNow();
    const seed = async (row: SeedRow | null, o: Parameters<typeof insertLibraryFile>[2] = {}) => {
      const id = await insertLibraryFile(s.db, { ownerId: s.alice.id }, o);
      if (row !== null) await seedItemExtraction(s.db, id, row);
      return id;
    };
    const list = async (query: string) => {
      const res = await call(s.app, s.alice.id, "GET", `/api/spaces/me/items?kind=file&${query}`);
      expect(res.statusCode, res.body).toBe(200);
      return res;
    };
    return { ...s, seed, list };
  }

  it("lists exactly the files whose text state is failed or partial", async () => {
    const s = await scene();
    const names = new Map<string, string>();
    for (const [name, , row, mime] of ROWS) names.set(await s.seed(row, mime === undefined ? {} : { mime }), name);
    const all = (await s.list("limit=100")).json().items as Array<{ id: string; textState?: { state: string } }>;
    expect(all).toHaveLength(ROWS.length);
    const warned = all.filter(i => i.textState?.state === "failed" || i.textState?.state === "partial").map(i => names.get(i.id));
    const listed = ids(await s.list("text=unread&limit=100")).map(id => names.get(id));
    expect(listed).toEqual(warned);
    expect([...listed].sort()).toEqual(ROWS.filter(([, unread]) => unread).map(([name]) => name).sort());
  });

  it("a file queued again stays listed", async () => {
    const s = await scene();
    const names = new Map<string, string>();
    for (const [name, , row] of ROWS) if (row !== null) names.set(await s.seed({ ...row, reextract: true }), name);
    const res = await s.list("text=unread&limit=100");
    expect(ids(res).map(id => names.get(id)).sort()).toEqual(ROWS.filter(([, unread]) => unread).map(([name]) => name).sort());
    for (const i of res.json().items) expect(i.textState).toEqual({ state: "pending" });
  });

  it("combines with search, type and space", async () => {
    const s = await scene();
    const g = await seedGroup(s.db, "G", [{ userId: s.alice.id, role: "admin" }]);
    const plan = await s.seed(FAILED, { fileName: "plan.pdf" });
    const sheet = await s.seed(FAILED, { fileName: "plan.csv", mime: "image/png" });
    await s.seed(FAILED, { fileName: "other.pdf" });
    await s.seed({ status: "done", segments: [PAGE] }, { fileName: "plan-read.pdf" });
    const grouped = await insertLibraryFile(s.db, { groupId: g.id }, { fileName: "plan.pdf" });
    await seedItemExtraction(s.db, grouped, FAILED);
    expect(ids(await s.list("text=unread&q=plan")).sort()).toEqual([plan, sheet].sort());
    expect(ids(await s.list("text=unread&q=plan&type=document"))).toEqual([plan]);
    expect(ids(await s.list("text=unread&q=plan&type=image"))).toEqual([sheet]);
    expect(ids(await call(s.app, s.alice.id, "GET", `/api/spaces/groups/${g.id}/items?kind=file&text=unread`))).toEqual([grouped]);
  });

  it.each(["created", "size"])("sorted by %s, a cursor goes on after files that were retried meanwhile", async sort => {
    const s = await scene();
    const expected: string[] = [];
    for (let i = 0; i < 6; i++) {
      expected.push(await s.seed(FAILED, { ageSeconds: 100 * i, size: 1000 - i }));
      await s.seed({ status: "done", segments: [PAGE] }, { ageSeconds: 100 * i + 50, size: 1000 - i });
    }
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let page = 0; page < 3; page++) {
      const res = await s.list(`text=unread&sort=${sort}&limit=2${cursor === null ? "" : `&cursor=${cursor}`}`);
      seen.push(...ids(res));
      cursor = res.json().nextCursor;
      for (const id of expected.slice(2 * page, 2 * page + 3)) expect((await call(s.app, s.alice.id, "POST", `/api/space-items/${id}/text-retry`)).statusCode).toBe(200);
    }
    expect(seen).toEqual(expected);
    expect(cursor).toBeNull();
  });

  it("any other value is 400", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    for (const q of ["text=other", "text=", "text=unread&text=unread"]) {
      const res = await call(app, alice.id, "GET", `/api/spaces/me/items?kind=file&${q}`);
      expect(res.statusCode, q).toBe(400);
      expect(res.json().error.code).toBe("invalid_body");
    }
  });

  it("the page says `textStates` only where an extractor is set up, also before it has answered and for an empty filtered list", async () => {
    const { app, db } = await buildTestApp();
    const without = await call(app, (await seedUser(db)).id, "GET", "/api/spaces/me/items?kind=file");
    expect(without.json()).toEqual({ items: [], nextCursor: null });
    const s = await extractionScene();
    await insertLibraryFile(s.db, { ownerId: s.alice.id });
    const all = (await call(s.app, s.alice.id, "GET", "/api/spaces/me/items?kind=file")).json();
    expect(all).toMatchObject({ textStates: true });
    expect(all.items).toHaveLength(1);
    expect((await call(s.app, s.alice.id, "GET", "/api/spaces/me/items?kind=file&text=unread")).json()).toEqual({ items: [], nextCursor: null, textStates: true });
  });
});

describe("POST /api/spaces/…/items/links", () => {
  it("adds a link (201); the same URL answers 200 created:false and keeps its title; refusals", async () => {
    const { app, db } = await buildTestApp();
    const { alice, carol, dave, g } = await groupScene(db);
    const url = `/api/spaces/groups/${g.id}/items/links`;

    const created = await call(app, alice.id, "POST", url, { url: "https://Example.com/Docs", title: "Docs" });
    expect(created.statusCode, created.body).toBe(201);
    expect(created.json()).toEqual({
      item: { id: expect.any(String), kind: "link", url: "https://example.com/Docs", title: "Docs", createdAt: expect.any(String), createdByHandle: alice.handle, canDelete: false },
      created: true,
    });
    const same = await call(app, alice.id, "POST", url, { url: "https://example.com:443/Docs", title: "Other" });
    expect(same.statusCode).toBe(200);
    expect(same.json()).toEqual({ item: created.json().item, created: false });
    expect(await db.select().from(noteReferences)).toEqual([]);

    expect((await call(app, alice.id, "POST", url, { url: "javascript:alert(1)" })).json().error.code).toBe("invalid_url");
    expect((await call(app, alice.id, "POST", url, { url: "https://x.example/", title: "t".repeat(201) })).json().error.code).toBe("invalid_title");
    expect((await call(app, carol.id, "POST", url, { url: "https://c.example/" })).statusCode).toBe(403);
    expect((await call(app, dave.id, "POST", url, { url: "https://d.example/" })).statusCode).toBe(404);
    expect((await call(app, dave.id, "POST", "/api/spaces/me/items/links", { url: "https://d.example/" })).statusCode).toBe(201);
  });

  it("refuses a new link at 10,000 and still reuses an existing one", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    await db.insert(spaceItems).values(Array.from({ length: MAX_SPACE_LINKS }, (_, i) => ({ ownerId: alice.id, kind: "link", url: `https://bulk.example/${i}` })));
    const full = await call(app, alice.id, "POST", "/api/spaces/me/items/links", { url: "https://new.example/" });
    expect(full.statusCode).toBe(409);
    expect(full.json().error).toEqual({ code: "link_limit_reached", message: "This space already has 10,000 links. Remove one before adding another." });
    const reuse = await call(app, alice.id, "POST", "/api/spaces/me/items/links", { url: "https://bulk.example/7" });
    expect(reuse.statusCode).toBe(200);
    expect(reuse.json().created).toBe(false);
  });
});

describe("PATCH /api/space-items/:id", () => {
  it("renames a link; a blank title clears it; a file, a bad body or a long title is 400; a reader 403; missing 404", async () => {
    const { app, db } = await buildTestApp();
    const { alice, carol, space } = await groupScene(db);
    const link = await seedItem(db, space, { url: "https://a.example/", title: "Old" });
    const file = await seedItem(db, space, { fileName: "a.png" });

    const res = await call(app, alice.id, "PATCH", `/api/space-items/${link.toUpperCase()}`, { title: "  New  " });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().item).toMatchObject({ id: link, kind: "link", title: "New", url: "https://a.example/" });
    expect((await call(app, alice.id, "PATCH", `/api/space-items/${link}`, { title: " " })).json().item.title).toBeNull();
    expect((await call(app, alice.id, "PATCH", `/api/space-items/${link}`, { title: null })).statusCode).toBe(200);

    const notLink = await call(app, alice.id, "PATCH", `/api/space-items/${file}`, { title: "x" });
    expect(notLink.statusCode).toBe(400);
    expect(notLink.json().error).toEqual({ code: "invalid_body", message: "Only links have a title." });
    expect((await call(app, alice.id, "PATCH", `/api/space-items/${link}`, { title: "t".repeat(201) })).json().error.code).toBe("invalid_title");
    for (const bad of [{}, { title: 5 }, { title: "a", url: "https://b.example/" }]) {
      expect((await call(app, alice.id, "PATCH", `/api/space-items/${link}`, bad)).statusCode, JSON.stringify(bad)).toBe(400);
    }
    expect((await call(app, carol.id, "PATCH", `/api/space-items/${link}`, { title: "x" })).statusCode).toBe(403);
    expect((await call(app, alice.id, "PATCH", `/api/space-items/${randomUUID()}`, { title: "x" })).statusCode).toBe(404);
    const [row] = await db.select().from(spaceItems).where(eq(spaceItems.id, link));
    expect(row!.title).toBeNull();
  });
});

describe("DELETE /api/space-items/:id", () => {
  it("removes the item, its references and its file; the referencing note's list loses one", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const alice = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    const up = await upload(app, alice.id, "/api/spaces/me/items/files", multipart(pngOf(20)));
    expect(up.statusCode, up.body).toBe(201);
    const fileId = up.json().item.id as string;
    const link = await seedItem(db, { kind: "user", id: alice.id }, { url: "https://a.example/" });
    expect((await call(app, alice.id, "POST", `/api/notes/${note.id}/references`, { targets: [{ kind: "item", itemId: fileId }, { kind: "item", itemId: link }] })).statusCode).toBe(201);
    expect(await filesIn(uploadsDir)).toEqual([fileId]);

    const res = await call(app, alice.id, "DELETE", `/api/space-items/${fileId}`);
    expect(res.statusCode, res.body).toBe(204);
    expect(await filesIn(uploadsDir)).toEqual([]);
    const list = (await call(app, alice.id, "GET", `/api/notes/${note.id}/references`)).json();
    expect(list.references.map((r: { itemId: string }) => r.itemId)).toEqual([link]);
    expect((await call(app, alice.id, "DELETE", `/api/space-items/${fileId}`)).statusCode).toBe(404);

    expect((await call(app, alice.id, "DELETE", `/api/space-items/${link}`)).statusCode).toBe(204);
    expect(await db.select().from(noteReferences)).toEqual([]);
  });

  it("group delete right: admin any item, creator with edit and delete their own; a member without delete 403; a reader 403", async () => {
    const { app, db } = await buildTestApp();
    const { alice, bob, carol, g, space } = await groupScene(db);
    const byAlice = await seedItem(db, space, { url: "https://a.example/", createdBy: alice.id });
    const byBob = await seedItem(db, space, { url: "https://b.example/", createdBy: bob.id });

    const noDelete = await call(app, alice.id, "DELETE", `/api/space-items/${byAlice}`);
    expect(noDelete.statusCode).toBe(403);
    expect(noDelete.json()).toEqual({ error: { code: "forbidden", message: "You can't delete this item." } });
    expect((await call(app, carol.id, "DELETE", `/api/space-items/${byAlice}`)).statusCode).toBe(403);

    await setMemberRole(db, g.id, alice.id, await seedRole(db, g.id, "editor", { canRead: true, canEdit: true, canDelete: true }));
    expect((await call(app, alice.id, "DELETE", `/api/space-items/${byBob}`)).statusCode).toBe(403);
    expect((await call(app, alice.id, "DELETE", `/api/space-items/${byAlice}`)).statusCode).toBe(204);
    expect((await call(app, bob.id, "DELETE", `/api/space-items/${byBob}`)).statusCode).toBe(204);
  });
});

describe("GET /api/space-items/:id/referrers", () => {
  it("lists readable referencing notes, trashed ones for those with the trash right, and counts the rest", async () => {
    const { app, db } = await buildTestApp();
    const { alice, carol, g, space } = await groupScene(db);
    const item = await seedItem(db, space, { url: "https://a.example/" });
    const live = await seedNote(db, { groupId: g.id }, { title: "Live" });
    const trashed = await seedNote(db, { groupId: g.id }, { title: "Trashed" });
    const eve = await seedUser(db);
    const foreign = await seedNote(db, { ownerId: eve.id }, { title: "Foreign" });
    await db.insert(noteReferences).values([live, trashed, foreign].map(n => ({ noteId: n.id, targetItemId: item, addedBy: alice.id })));
    await markTrashed(db.$client, trashed.id, alice.id);

    const res = await call(app, alice.id, "GET", `/api/space-items/${item}/referrers`);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ notes: [{ id: live.id, title: "Live", path: expect.any(String), trashed: false }], hiddenCount: 2, nextCursor: null });
    expect((await call(app, carol.id, "GET", `/api/space-items/${item}/referrers`)).statusCode).toBe(403);
    expect((await call(app, alice.id, "GET", `/api/space-items/${randomUUID()}/referrers`)).statusCode).toBe(404);
    expect((await call(app, alice.id, "GET", "/api/space-items/nope/referrers")).statusCode).toBe(404);
  });

  it("pages in the order the references were added; each page counts its own hidden notes; bad limits and cursors are 400", async () => {
    const { app, db } = await buildTestApp();
    const { alice, g, space } = await groupScene(db);
    const item = await seedItem(db, space, { url: "https://a.example/" });
    const eve = await seedUser(db);
    const [first, second] = await Promise.all([seedNote(db, { groupId: g.id }, { title: "First" }), seedNote(db, { groupId: g.id }, { title: "Second" })]);
    const foreign = await seedNote(db, { ownerId: eve.id }, { title: "Foreign" });
    const order = [first.id, foreign.id, second.id];
    for (const [i, noteId] of order.entries()) {
      await db.insert(noteReferences).values({ noteId, targetItemId: item, addedBy: alice.id, addedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, i)) });
    }
    const base = `/api/space-items/${item}/referrers`;

    const pages = await allPages(app, alice.id, c => `${base}?limit=2${c === null ? "" : `&cursor=${c}`}`);
    expect(pages.map(p => [(p.notes as Array<{ id: string }>).map(n => n.id), p.hiddenCount])).toEqual([[[first.id], 1], [[second.id], 0]]);

    for (const q of ["limit=0", "limit=101", "limit=x", "cursor=%25%25%25", `cursor=${cursorOf("2026-13-45 99:99:99")}`, `cursor=${cursorOf("yesterday")}`, "other=1"]) {
      const res = await call(app, alice.id, "GET", `${base}?${q}`);
      expect(res.statusCode, q).toBe(400);
      expect(res.json().error.code, q).toBe("invalid_body");
    }
  });
});

describe("GET /api/space-items/:id/referrers: references added at the same moment", () => {
  it("limit=1 pages through all of them once each, ordered by reference id", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const item = await seedItem(db, { kind: "user", id: alice.id }, { url: "https://a.example/" });
    const sameMoment = new Date(Date.UTC(2026, 0, 1));
    const noteIds: string[] = [];
    for (let i = 0; i < 3; i++) {
      const n = await seedNote(db, { ownerId: alice.id });
      await db.insert(noteReferences).values({ noteId: n.id, targetItemId: item, addedBy: alice.id, addedAt: sameMoment });
      noteIds.push(n.id);
    }
    const byRefId = (await db.select({ id: noteReferences.id, noteId: noteReferences.noteId }).from(noteReferences).where(eq(noteReferences.targetItemId, item)))
      .sort((a, b) => (a.id < b.id ? -1 : 1))
      .map(r => r.noteId);
    const pages = await allPages(app, alice.id, c => `/api/space-items/${item}/referrers?limit=1${c === null ? "" : `&cursor=${c}`}`);
    expect(pages.flatMap(p => (p.notes as Array<{ id: string }>).map(n => n.id))).toEqual(byRefId);
    expect(new Set(byRefId)).toEqual(new Set(noteIds));
  });
});

describe("library reads and the content-read budget", () => {
  it("the list and the referrers count against contentRead after the access check; refusals before it cost nothing", async () => {
    const { app, db } = await buildTestApp({ limiters: freshLimiters({ contentRead: new FixedWindowLimiter({ limit: 2, windowMs: 60_000 }) }) });
    const { alice, dave, g, space } = await groupScene(db);
    const item = await seedItem(db, space, { url: "https://a.example/" });
    const base = `/api/spaces/groups/${g.id}/items`;

    expect((await call(app, alice.id, "GET", `/api/spaces/groups/${randomUUID()}/items?kind=link`)).statusCode).toBe(404);
    expect((await call(app, alice.id, "GET", `/api/space-items/${randomUUID()}/referrers`)).statusCode).toBe(404);
    expect((await call(app, alice.id, "GET", `${base}?kind=nope`)).statusCode).toBe(400);
    expect((await call(app, alice.id, "GET", `${base}?kind=link`)).statusCode).toBe(200);
    expect((await call(app, alice.id, "GET", `/api/space-items/${item}/referrers`)).statusCode).toBe(200);
    for (const url of [`${base}?kind=link`, `/api/space-items/${item}/referrers`]) {
      const res = await call(app, alice.id, "GET", url);
      expect(res.statusCode, url).toBe(429);
      expect(res.json(), url).toEqual({ error: { code: "too_many_requests", message: "Too many reads. Wait a moment and try again." } });
    }
    expect((await call(app, dave.id, "GET", `${base}?kind=link`)).statusCode).toBe(404);
  });
});

describe("keyset cursors under a non-ISO DateStyle", () => {
  it("a cursor in the `::text` form earlier versions issued still pages", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const [newer, older] = [await seedItem(db, { kind: "user", id: alice.id }, { url: "https://a.example/" }), await seedItem(db, { kind: "user", id: alice.id }, { url: "https://b.example/" })];
    await db.$client.query(`update space_items set created_at = '2026-01-02 03:04:05.123456+00'::timestamptz - (url = 'https://b.example/')::int * interval '1 second' where id = any($1)`, [[newer, older]]);
    const { text } = (await db.$client.query(`select created_at::text as text from space_items where id = $1`, [newer])).rows[0];
    expect(text).toMatch(/^\d{4}-\d\d-\d\d \d\d:\d\d:\d\d\.123456[+-]\d\d/);
    const legacy = Buffer.from(`${text}|${newer}`, "utf8").toString("base64url");
    const res = await call(app, alice.id, "GET", `/api/spaces/me/items?kind=link&sort=created&cursor=${legacy}`);
    expect(res.statusCode, res.body).toBe(200);
    expect(ids(res)).toEqual([older]);
  });

  it("the library list, the referrers and the change log page through every row", async () => {
    const fresh = await freshDb();
    // MDY and UTC keep the driver's own timestamp parsing (JavaScript's Date) right, so only the cursors are under test.
    const pool = new Pool({ connectionString: fresh.url, options: "-c DateStyle=SQL,MDY -c TimeZone=UTC" });
    try {
      const shown = (await pool.query(`select current_setting('DateStyle') as style, '2026-01-02 03:04:05.123456+00'::timestamptz::text as text`)).rows[0];
      expect(shown.style).toBe("SQL, MDY");
      expect(shown.text).not.toMatch(/^2026-/);
      const { app, db } = await buildTestApp({ db: createDb(pool) });
      const alice = await seedUser(db);
      const space: Space = { kind: "user", id: alice.id };
      const links: string[] = [];
      for (let i = 0; i < 3; i++) {
        const id = await seedItem(db, space, { url: `https://${i}.example/` });
        await pool.query(`update space_items set created_at = '2026-01-02 03:04:05+00'::timestamptz + $2 * interval '1.000001 second' where id = $1`, [id, i]);
        links.push(id);
      }

      const listed = await allPages(app, alice.id, c => `/api/spaces/me/items?kind=link&sort=created&limit=1${c === null ? "" : `&cursor=${c}`}`);
      expect(listed.flatMap(p => (p.items as Array<{ id: string }>).map(i => i.id))).toEqual([...links].reverse());

      const notesReferencing: string[] = [];
      for (let i = 0; i < 3; i++) {
        const n = await seedNote(db, { ownerId: alice.id });
        await pool.query(
          `insert into note_references (note_id, target_item_id, added_by, added_at) values ($1, $2, $3, '2026-01-02 03:04:05+00'::timestamptz + $4 * interval '1.000001 second')`,
          [n.id, links[0], alice.id, i],
        );
        notesReferencing.push(n.id);
      }
      const referrers = await allPages(app, alice.id, c => `/api/space-items/${links[0]}/referrers?limit=1${c === null ? "" : `&cursor=${c}`}`);
      expect(referrers.flatMap(p => (p.notes as Array<{ id: string }>).map(n => n.id))).toEqual(notesReferencing);

      const host = await seedNote(db, { ownerId: alice.id });
      await pool.query(
        `insert into note_reference_events (note_id, user_id, action, source, target_kind, target_id, created_at)
         select $1, $2, 'add', 'web', 'note', gen_random_uuid(), '2026-01-02 03:04:05+00'::timestamptz + g * interval '1.000001 second' from generate_series(1, 51) g`,
        [host.id, alice.id],
      );
      const events = await allPages(app, alice.id, c => `/api/notes/${host.id}/references/events${c === null ? "" : `?cursor=${c}`}`);
      expect(events).toHaveLength(2);
      expect(new Set(events.flatMap(p => (p.events as Array<{ id: string }>).map(e => e.id))).size).toBe(51);
    } finally {
      await pool.end();
    }
  });
});

describe("GET /api/space-items/:id/file", () => {
  it("download: member ok; non-member via a same-space referencing note ok; via another note 403; missing 404", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const space: Space = { kind: "user", id: alice.id };
    const file = await seedItem(db, space, { fileName: "photo.png", size: 64 });
    const bytes = pngOf(64);
    await writeFile(uploadFilePath(uploadsDir, file), bytes);
    const shared = await seedNote(db, { ownerId: alice.id });
    const other = await seedNote(db, { ownerId: alice.id });
    await db.insert(noteReferences).values({ noteId: shared.id, targetItemId: file, addedBy: alice.id });
    await seedShare(db, shared.id, bob.id, "viewer");
    await seedShare(db, other.id, bob.id, "viewer");
    const url = `/api/space-items/${file}/file`;

    const own = await call(app, alice.id, "GET", url);
    expect(own.statusCode).toBe(200);
    expect(own.rawPayload.equals(bytes)).toBe(true);
    expect(own.headers).toMatchObject({ "content-type": "image/png", "x-content-type-options": "nosniff" });
    const range = await app.inject({ method: "GET", url, headers: { range: "bytes=0-7" }, cookies: await cookieOf(alice.id) });
    expect(range.statusCode).toBe(206);
    expect(range.rawPayload.equals(bytes.subarray(0, 8))).toBe(true);

    expect((await call(app, bob.id, "GET", `${url}?note=${shared.id}`)).statusCode).toBe(200);
    for (const via of [url, `${url}?note=${other.id}`, `${url}?note=not-a-uuid`]) {
      const res = await call(app, bob.id, "GET", via);
      expect(res.statusCode, via).toBe(403);
      expect(res.json()).toEqual({ error: { code: "forbidden", message: "You don't have access to this file." } });
    }
    const link = await seedItem(db, space, { url: "https://a.example/" });
    for (const missing of [`/api/space-items/${randomUUID()}/file`, "/api/space-items/x/file", `/api/space-items/${link}/file`]) {
      const res = await call(app, alice.id, "GET", missing);
      expect(res.statusCode, missing).toBe(404);
      expect(res.json()).toEqual({ error: { code: "not_found", message: "No file with that id." } });
    }
    expect((await call(app, alice.id, "GET", `${url}?x=1`)).statusCode).toBe(400);
  });
});

describe("site admins and the library", () => {
  it("site admin who isn't a member: list, rename and delete are 404 with the same body as a missing group or item", async () => {
    const { app, db } = await buildTestApp();
    const { space, g } = await groupScene(db);
    const admin = await seedUser(db, { isAdmin: true });
    const link = await seedItem(db, space, { url: "https://a.example/" });

    const list = await call(app, admin.id, "GET", `/api/spaces/groups/${g.id}/items?kind=link`);
    const missingGroup = await call(app, admin.id, "GET", `/api/spaces/groups/${randomUUID()}/items?kind=link`);
    const badGroup = await call(app, admin.id, "GET", "/api/spaces/groups/nope/items?kind=link");
    expect([list.statusCode, missingGroup.statusCode, badGroup.statusCode]).toEqual([404, 404, 404]);
    expect(new Set([list.body, missingGroup.body, badGroup.body]).size).toBe(1);
    expect((await call(app, admin.id, "POST", `/api/spaces/groups/${g.id}/items/links`, { url: "https://b.example/" })).body).toBe(list.body);

    const rename = await call(app, admin.id, "PATCH", `/api/space-items/${link}`, { title: "x" });
    const del = await call(app, admin.id, "DELETE", `/api/space-items/${link}`);
    const missingItem = await call(app, admin.id, "DELETE", `/api/space-items/${randomUUID()}`);
    const referrers = await call(app, admin.id, "GET", `/api/space-items/${link}/referrers`);
    expect([rename.statusCode, del.statusCode, missingItem.statusCode, referrers.statusCode]).toEqual([404, 404, 404, 404]);
    expect(new Set([rename.body, del.body, missingItem.body, referrers.body]).size).toBe(1);
    expect(JSON.parse(del.body)).toEqual({ error: { code: "not_found", message: "Space item not found." } });
    expect(await db.select().from(spaceItems).where(eq(spaceItems.id, link))).toHaveLength(1);
  });
});

describe("POST /api/spaces/…/items/files", () => {
  it("stores the file in the library (201); a reader 403 and an outsider 404 close the connection; refused and failed uploads leave no file", async () => {
    let demote: (() => Promise<unknown>) | null = null;
    const built = await buildTestApp({ groupTestHook: async point => { if (point === "upload-received") await demote?.(); } });
    const { app, db, uploadsDir } = built;
    const { alice, carol, dave, g } = await groupScene(db);
    const url = `/api/spaces/groups/${g.id}/items/files`;

    const ok = await upload(app, alice.id, url, multipart(pngOf(25), "diagram.png"));
    expect(ok.statusCode, ok.body).toBe(201);
    expect(ok.json()).toEqual({
      item: { id: expect.any(String), kind: "file", fileName: "diagram.png", mime: "image/png", size: 25, createdAt: expect.any(String), createdByHandle: alice.handle, canDelete: false },
    });
    expect(await filesIn(uploadsDir)).toEqual([ok.json().item.id]);
    expect(await db.select().from(noteReferences)).toEqual([]);

    for (const [who, status] of [[carol.id, 403], [dave.id, 404]] as const) {
      const res = await upload(app, who, url, multipart(pngOf(25)));
      expect(res.statusCode).toBe(status);
      expect(res.headers.connection).toBe("close");
    }
    expect((await upload(app, alice.id, url, multipart(Buffer.alloc(300, 0x01), "a.bin", "application/octet-stream"))).statusCode).toBe(415);

    const reader = await seedRole(db, g.id, "reader2", { canRead: true });
    demote = () => setMemberRole(db, g.id, alice.id, reader);
    const lost = await upload(app, alice.id, url, multipart(pngOf(25)));
    expect(lost.statusCode).toBe(403);
    expect(await filesIn(uploadsDir)).toEqual([ok.json().item.id]);
    expect(await db.select().from(spaceItems)).toHaveLength(1);

    const personal = await upload(app, dave.id, "/api/spaces/me/items/files", multipart(pngOf(25)));
    expect(personal.statusCode).toBe(201);
    const [row] = await db.select().from(spaceItems).where(eq(spaceItems.id, personal.json().item.id));
    expect(row).toMatchObject({ ownerId: dave.id, groupId: null, createdBy: dave.id });
  });
});
