import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { describe, expect, it } from "vitest";
import { SESSION_COOKIE } from "@knotebook/shared";
import type { Db } from "../src/db/index.js";
import { noteReferences, notes, spaceItems } from "../src/db/schema.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { uploadFilePath } from "../src/uploads/service.js";
import { buildCollabTestApp, buildTestApp, freshLimiters } from "./helpers.js";
import { seedTokenForUser } from "./editing-helpers.js";
import { cookieOf, seedGroup, seedNote, seedRole, seedShare, seedUser, setMemberRole } from "./group-helpers.js";
import { mcpPost, rpc } from "./mcp-helpers.js";
import { pngOf, seedSpaceItem } from "./storage-helpers.js";

const NOTE_NOT_FOUND = "No note with that id. It may not exist, it may not be shared with you, or it may belong to a group you aren't in.";
const NOT_MEMBER = "You aren't a member of this note's space library, so you can't list it.";
const BAD_CURSOR = "The `cursor` value is not one this server issued. Omit it to start over.";

type Auth = { token: string } | { cookie: string };
type Result = { isError?: true; structuredContent: Record<string, unknown> };

async function call(app: FastifyInstance, auth: Auth, name: string, args: Record<string, unknown>): Promise<Result> {
  const res = await mcpPost(app, rpc("tools/call", { name, arguments: args }), auth);
  expect(res.statusCode).toBe(200);
  return res.json().result as Result;
}

async function ok<T = Record<string, unknown>>(app: FastifyInstance, auth: Auth, name: string, args: Record<string, unknown>): Promise<T> {
  const r = await call(app, auth, name, args);
  expect(r.isError, JSON.stringify(r)).toBeUndefined();
  return r.structuredContent as T;
}

const session = async (userId: string): Promise<Auth> => ({ cookie: (await cookieOf(userId))[SESSION_COOKIE]! });

type Ref = { referenceId: string; kind: string; accessible: boolean } & Record<string, unknown>;
type RefPage = { noteId: string; references: Ref[]; nextOffset: number | null };

async function addRef(db: Db, noteId: string, target: { note: string } | { item: string }, at: number): Promise<string> {
  const [r] = await db
    .insert(noteReferences)
    .values({ noteId, ...("note" in target ? { targetNoteId: target.note } : { targetItemId: target.item }), addedAt: new Date(Date.UTC(2026, 0, 1, 0, 0, at)) })
    .returning({ id: noteReferences.id });
  return r!.id;
}

/**
 * Group G: alice is a library member; bob's role there can only read. Group H: both are members. The main note is in G and references
 * a G note, alice's personal note, a G file and two G links.
 */
async function referencesScene(db: Db) {
  const alice = await seedUser(db);
  const bob = await seedUser(db);
  const g = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }, { userId: bob.id, role: "member" }]);
  await setMemberRole(db, g.id, bob.id, await seedRole(db, g.id, "reader", { canRead: true }));
  const h = await seedGroup(db, "H", [{ userId: alice.id, role: "member" }, { userId: bob.id, role: "member" }]);
  const main = await seedNote(db, { groupId: g.id }, { title: "Main" });
  const target = await seedNote(db, { groupId: g.id }, { title: "Target" });
  const priv = await seedNote(db, { ownerId: alice.id }, { title: "Private" });
  const space = { kind: "group", id: g.id } as const;
  const file = await seedSpaceItem(db, space, { size: 64 });
  const titled = await seedSpaceItem(db, space, { url: "https://example.com/spec" });
  await db.update(spaceItems).set({ title: "Spec" }).where(eq(spaceItems.id, titled));
  const untitled = await seedSpaceItem(db, space, { url: "https://example.com/plain" });
  const refs = {
    untitled: await addRef(db, main.id, { item: untitled }, 1),
    file: await addRef(db, main.id, { item: file }, 2),
    priv: await addRef(db, main.id, { note: priv.id }, 3),
    titled: await addRef(db, main.id, { item: titled }, 4),
    target: await addRef(db, main.id, { note: target.id }, 5),
  };
  return { alice, bob, g, h, main, target, priv, file, titled, untitled, refs };
}

describe("list_note_references", () => {
  it("lists three kinds; after a move a non-member gets only referenceId, kind and accessible", async () => {
    const { app, db } = await buildTestApp();
    const s = await referencesScene(db);
    const aliceToken = { token: (await seedTokenForUser(db, s.alice.id, "notes:read")).token };
    const bobToken = { token: (await seedTokenForUser(db, s.bob.id, "notes:read")).token };

    const noteRef = { referenceId: s.refs.target, kind: "note", accessible: true, noteId: s.target.id, title: "Target" };
    const fileRef = { referenceId: s.refs.file, kind: "file", accessible: true, itemId: s.file, fileName: "f.bin", mime: "application/octet-stream", size: 64 };
    const untitledRef = { referenceId: s.refs.untitled, kind: "link", accessible: true, itemId: s.untitled, url: "https://example.com/plain", title: null };
    const titledRef = { referenceId: s.refs.titled, kind: "link", accessible: true, itemId: s.titled, url: "https://example.com/spec", title: "Spec" };
    const hiddenPriv = { referenceId: s.refs.priv, kind: "note", accessible: false };

    expect(await ok<RefPage>(app, aliceToken, "list_note_references", { note_id: s.main.id })).toEqual({
      noteId: s.main.id,
      references: [
        { referenceId: s.refs.priv, kind: "note", accessible: true, noteId: s.priv.id, title: "Private" },
        noteRef,
        fileRef,
        untitledRef,
        titledRef,
      ],
      nextOffset: null,
    });
    // Same space as the note: bob reads the file and links through it, but not alice's personal note.
    expect((await ok<RefPage>(app, bobToken, "list_note_references", { note_id: s.main.id.toUpperCase() })).references).toEqual([
      hiddenPriv, noteRef, fileRef, untitledRef, titledRef,
    ]);

    await db.update(notes).set({ groupId: s.h.id }).where(eq(notes.id, s.main.id));
    const after = await ok<RefPage>(app, bobToken, "list_note_references", { note_id: s.main.id });
    expect(after.references).toEqual([
      hiddenPriv,
      noteRef,
      { referenceId: s.refs.file, kind: "file", accessible: false },
      { referenceId: s.refs.untitled, kind: "link", accessible: false },
      { referenceId: s.refs.titled, kind: "link", accessible: false },
    ]);
    for (const r of after.references.filter(r => !r.accessible)) expect(Object.keys(r).sort()).toEqual(["accessible", "kind", "referenceId"]);
    const wire = JSON.stringify(after);
    for (const hidden of [s.file, s.titled, s.untitled, s.priv.id, "f.bin", "Spec", "example.com", "Private"]) expect(wire, hidden).not.toContain(hidden);

    // alice is still a library member of G, so she keeps seeing them.
    expect((await ok<RefPage>(app, aliceToken, "list_note_references", { note_id: s.main.id })).references.slice(2)).toEqual([fileRef, untitledRef, titledRef]);

    // Same visibility as the web panel, viewer by viewer.
    for (const user of [s.alice, s.bob]) {
      const mcp = await ok<RefPage>(app, await session(user.id), "list_note_references", { note_id: s.main.id });
      const web = (await app.inject({ method: "GET", url: `/api/notes/${s.main.id}/references`, cookies: await cookieOf(user.id) })).json() as {
        references: Array<{ id: string; accessible: boolean }>;
      };
      expect(mcp.references.map(r => [r.referenceId, r.accessible])).toEqual(web.references.map(r => [r.id, r.accessible]));
    }
  });

  it("a note you can't read is not_found and costs no read; a readable one costs one", async () => {
    const contentRead = new FixedWindowLimiter({ limit: 1, windowMs: 600_000 });
    const { app, db } = await buildTestApp({ limiters: freshLimiters({ contentRead }) });
    const s = await referencesScene(db);
    const carol = await seedUser(db);
    const carolToken = { token: (await seedTokenForUser(db, carol.id, "notes:read")).token };

    const missing = await call(app, carolToken, "list_note_references", { note_id: s.main.id });
    expect(missing.structuredContent).toEqual({ code: "not_found", message: NOTE_NOT_FOUND });
    expect((await call(app, carolToken, "list_note_references", { note_id: randomUUID() })).structuredContent).toEqual({ code: "not_found", message: NOTE_NOT_FOUND });

    const own = await seedNote(db, { ownerId: carol.id });
    expect((await ok<RefPage>(app, carolToken, "list_note_references", { note_id: own.id })).references).toEqual([]);
    expect((await call(app, carolToken, "list_note_references", { note_id: own.id })).structuredContent.code).toBe("too_many_requests");
  });

  it("offset skips that many references; past the end the list is empty", async () => {
    const { app, db } = await buildTestApp();
    const s = await referencesScene(db);
    const auth = { token: (await seedTokenForUser(db, s.alice.id, "notes:read")).token };
    const page = await ok<RefPage>(app, auth, "list_note_references", { note_id: s.main.id, offset: 3 });
    expect(page.references.map(r => r.referenceId)).toEqual([s.refs.untitled, s.refs.titled]);
    expect(page.nextOffset).toBeNull();
    expect(await ok<RefPage>(app, auth, "list_note_references", { note_id: s.main.id, offset: 99 })).toEqual({ noteId: s.main.id, references: [], nextOffset: null });
  });

  it("a trashed target note is listed as only referenceId, kind and accessible: false", async () => {
    const { app, db } = await buildTestApp();
    const s = await referencesScene(db);
    const auth = { token: (await seedTokenForUser(db, s.alice.id, "notes:read")).token };
    await db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, s.target.id));
    const refs = (await ok<RefPage>(app, auth, "list_note_references", { note_id: s.main.id })).references;
    expect(refs.find(r => r.referenceId === s.refs.target)).toEqual({ referenceId: s.refs.target, kind: "note", accessible: false });
    expect(JSON.stringify(refs)).not.toContain(s.target.id);
    expect(JSON.stringify(refs)).not.toContain("Target");
  });

  it("a listed file's itemId gets a space_file_download token for the note", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const s = await referencesScene(db);
    await writeFile(uploadFilePath(uploadsDir, s.file), pngOf(64));
    const auth = { token: (await seedTokenForUser(db, s.alice.id, "notes:read")).token };
    const file = (await ok<RefPage>(app, auth, "list_note_references", { note_id: s.main.id })).references.find(r => r.kind === "file")!;
    const issued = await ok<{ purpose: string; url: string }>(app, auth, "create_transfer_token", {
      note_id: s.main.id, purpose: "space_file_download", space_item_id: file.itemId,
    });
    expect(issued.purpose).toBe("space_file_download");
    expect(issued.url.endsWith(`/api/space-items/${s.file}/file`)).toBe(true);

    // After a move a library member of the old space still gets one, as the web still opens the file for her.
    await db.update(notes).set({ groupId: s.h.id }).where(eq(notes.id, s.main.id));
    const moved = (await ok<RefPage>(app, auth, "list_note_references", { note_id: s.main.id })).references.find(r => r.kind === "file")!;
    expect(moved.accessible).toBe(true);
    const again = await ok<{ url: string; token: string }>(app, auth, "create_transfer_token", {
      note_id: s.main.id, purpose: "space_file_download", space_item_id: moved.itemId,
    });
    const res = await app.inject({ method: "GET", url: new URL(again.url).pathname, headers: { authorization: `Bearer ${again.token}` } });
    expect(res.statusCode).toBe(200);
  });

  it("after a move, someone who reads the note but isn't a library member of the file's space gets not_found, as the list shows", async () => {
    const { app, db } = await buildTestApp();
    const s = await referencesScene(db);
    await db.update(notes).set({ groupId: s.h.id }).where(eq(notes.id, s.main.id));
    const auth = { token: (await seedTokenForUser(db, s.bob.id, "notes:read")).token };
    const file = (await ok<RefPage>(app, auth, "list_note_references", { note_id: s.main.id })).references.find(r => r.referenceId === s.refs.file)!;
    expect(file).toEqual({ referenceId: s.refs.file, kind: "file", accessible: false });
    const refused = await call(app, auth, "create_transfer_token", { note_id: s.main.id, purpose: "space_file_download", space_item_id: s.file });
    expect(refused.structuredContent).toEqual({ code: "not_found", message: "This note has no reference to a file with that id that you can read." });
    const web = await app.inject({ method: "GET", url: `/api/space-items/${s.file}/file?note=${s.main.id}`, cookies: await cookieOf(s.bob.id) });
    expect(web.statusCode).toBe(403);
  });

  it("a copy in another space keeps the file reference: a library member of the file's space gets a token for it, a non-member gets not_found", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const s = await referencesScene(db);
    await writeFile(uploadFilePath(uploadsDir, s.file), pngOf(64));
    const auth = { token: (await seedTokenForUser(db, s.alice.id, "notes:read notes:write")).token };
    const copy = (await ok<{ note: { id: string } }>(app, auth, "copy_note", { note_id: s.main.id })).note.id;
    const file = (await ok<RefPage>(app, auth, "list_note_references", { note_id: copy })).references.find(r => r.kind === "file")!;
    expect(file).toMatchObject({ accessible: true, itemId: s.file });
    const issued = await ok<{ url: string; token: string }>(app, auth, "create_transfer_token", { note_id: copy, purpose: "space_file_download", space_item_id: s.file });
    const res = await app.inject({ method: "GET", url: new URL(issued.url).pathname, headers: { authorization: `Bearer ${issued.token}` } });
    expect(res.statusCode).toBe(200);

    // bob reads G's notes but isn't a library member, so his own copy lists the file as inaccessible and gets no token.
    const bobAuth = { token: (await seedTokenForUser(db, s.bob.id, "notes:read notes:write")).token };
    const bobCopy = (await ok<{ note: { id: string } }>(app, bobAuth, "copy_note", { note_id: s.main.id })).note.id;
    const bobFile = (await ok<RefPage>(app, bobAuth, "list_note_references", { note_id: bobCopy })).references.find(r => r.kind === "file")!;
    expect(bobFile.accessible).toBe(false);
    const refused = await call(app, bobAuth, "create_transfer_token", { note_id: bobCopy, purpose: "space_file_download", space_item_id: s.file });
    expect(refused.structuredContent).toEqual({ code: "not_found", message: "This note has no reference to a file with that id that you can read." });
  });
});

type ItemPage = { noteId: string; kind: string; items: Array<Record<string, unknown>>; nextCursor: string | null; pageCutShort?: true };

describe("list_space_items", () => {
  it("list_space_items: members only; a share editor gets forbidden, an unreadable note not_found", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const bob = await seedUser(db);
    const carol = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    await seedShare(db, note.id, bob.id, "editor");
    const space = { kind: "user", id: alice.id } as const;
    const file = await seedSpaceItem(db, space, { size: 9 });
    const link = await seedSpaceItem(db, space, { url: "https://example.com/x" });
    const [row] = await db.select({ createdAt: spaceItems.createdAt }).from(spaceItems).where(eq(spaceItems.id, file));

    const aliceAuth = { token: (await seedTokenForUser(db, alice.id, "notes:read")).token };
    expect(await ok<ItemPage>(app, aliceAuth, "list_space_items", { note_id: note.id, kind: "file" })).toEqual({
      noteId: note.id,
      kind: "file",
      items: [{ itemId: file, kind: "file", fileName: "f.bin", mime: "application/octet-stream", size: 9, createdAt: row!.createdAt.toISOString(), createdByHandle: null }],
      nextCursor: null,
    });
    const links = await ok<ItemPage>(app, await session(alice.id), "list_space_items", { note_id: note.id, kind: "link" });
    expect(links.items.map(i => [i.itemId, i.url, i.title])).toEqual([[link, "https://example.com/x", null]]);

    for (const [auth, message] of [
      [{ token: (await seedTokenForUser(db, bob.id, "notes:read notes:write")).token }, `${NOT_MEMBER} You can still add links to this note, and upload a file to it (that adds a new copy to the library), if you can edit it.`],
      [await session(bob.id), `${NOT_MEMBER} You can still add links to this note if you can edit it.`],
      [{ token: (await seedTokenForUser(db, bob.id, "notes:read")).token }, NOT_MEMBER],
    ] as const) {
      expect((await call(app, auth, "list_space_items", { note_id: note.id, kind: "file" })).structuredContent).toEqual({ code: "forbidden", message });
    }
    const carolAuth = { token: (await seedTokenForUser(db, carol.id, "notes:read")).token };
    expect((await call(app, carolAuth, "list_space_items", { note_id: note.id, kind: "file" })).structuredContent).toEqual({ code: "not_found", message: NOTE_NOT_FOUND });

    // A group reader who isn't a library member is refused too; an editor role is a member.
    const g = await seedGroup(db, "G", [{ userId: bob.id, role: "member" }, { userId: carol.id, role: "member" }]);
    await setMemberRole(db, g.id, carol.id, await seedRole(db, g.id, "reader", { canRead: true }));
    const groupNote = await seedNote(db, { groupId: g.id });
    const groupFile = await seedSpaceItem(db, { kind: "group", id: g.id }, { size: 3 });
    expect((await call(app, carolAuth, "list_space_items", { note_id: groupNote.id, kind: "file" })).structuredContent).toEqual({ code: "forbidden", message: NOT_MEMBER });
    expect((await ok<ItemPage>(app, await session(bob.id), "list_space_items", { note_id: groupNote.id, kind: "file" })).items.map(i => i.itemId)).toEqual([groupFile]);
  });

  it("filters by query and type, pages with the cursor, and refuses a cursor it didn't issue", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const note = await seedNote(db, { ownerId: alice.id });
    const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s));
    const [report, photo, clip] = await db
      .insert(spaceItems)
      .values([
        { ownerId: alice.id, kind: "file", fileName: "Report.pdf", mime: "application/pdf", size: 1, createdAt: at(1), createdBy: alice.id },
        { ownerId: alice.id, kind: "file", fileName: "photo.png", mime: "image/png", size: 2, createdAt: at(2) },
        { ownerId: alice.id, kind: "file", fileName: "clip.mp4", mime: "video/mp4", size: 3, createdAt: at(3) },
      ])
      .returning({ id: spaceItems.id });
    const auth = { token: (await seedTokenForUser(db, alice.id, "notes:read")).token };
    const ids = (p: ItemPage) => p.items.map(i => i.itemId);

    const byName = await ok<ItemPage>(app, auth, "list_space_items", { note_id: note.id, kind: "file", query: "REPORT" });
    expect(ids(byName)).toEqual([report!.id]);
    expect(byName.items[0]!.createdByHandle).toBe(alice.handle);
    expect(ids(await ok<ItemPage>(app, auth, "list_space_items", { note_id: note.id, kind: "file", type: "media" }))).toEqual([clip!.id]);
    const link = await seedSpaceItem(db, { kind: "user", id: alice.id }, { url: "https://example.com/report" });
    expect(ids(await ok<ItemPage>(app, auth, "list_space_items", { note_id: note.id, kind: "link", type: "image" }))).toEqual([link]);
    expect(ids(await ok<ItemPage>(app, auth, "list_space_items", { note_id: note.id, kind: "link", query: "REPORT" }))).toEqual([link]);

    const seen: unknown[] = [];
    let cursor: string | undefined;
    for (;;) {
      const page = await ok<ItemPage>(app, auth, "list_space_items", { note_id: note.id, kind: "file", limit: 2, ...(cursor === undefined ? {} : { cursor }) });
      seen.push(...ids(page));
      if (page.nextCursor === null) break;
      cursor = page.nextCursor;
    }
    expect(seen).toEqual([clip!.id, photo!.id, report!.id]);

    expect((await call(app, auth, "list_space_items", { note_id: note.id, kind: "file", cursor: "bm90LWEtY3Vyc29y" })).structuredContent).toEqual({
      code: "invalid_body", message: BAD_CURSOR,
    });
  });
});

type ListedTool = { name: string; description: string };
async function listedTools(app: FastifyInstance, auth: Auth): Promise<ListedTool[]> {
  return (await mcpPost(app, rpc("tools/list"), auth)).json().result.tools as ListedTool[];
}
const descriptionOf = async (app: FastifyInstance, auth: Auth, name: string) => (await listedTools(app, auth)).find(t => t.name === name)!.description;

const LNR_HEAD_1 = "List a note's references: other notes, files from a space's library, and web links, attached to the note apart from its content.";
const LNR_HEAD_2 = "Each has a `referenceId` and a `kind` (`note`, `file` or `link`); one you can't access has only those two and `accessible: false`.";
const LNR_READ = "Read a referenced note with read_note_outline and read_note_section, passing its `noteId`.";
const LNR_TOKEN_FILE =
  "To download a referenced file, call create_transfer_token with purpose `space_file_download`, this note's id as `note_id` " +
  "and the file's `itemId` as `space_item_id`; that works for every file listed as accessible, including one from another " +
  "space's library (after the note was moved or copied from another space) when you are a member of that library.";
const LNR_SESSION_FILE = "No tool on this connection returns the contents of a referenced file.";
const LNR_LINK = "For a link, only its `url` and `title` are stored, not the page itself.";
const LNR_PAGING = "When the list is too long for one reply, `nextOffset` is a number: pass it back as `offset` for the rest; it is null on the last page.";

const LSI_1 =
  "List the files or the links in the library of the space a note is in — its owner's personal space or its group — newest first, to find an item's `itemId`.";
const LSI_2 =
  "Only the space's library members can list it: the owner of a personal space; in a group, a member whose role can edit notes, or can both manage the group and read notes.";
const LSI_3 = "Pass `query` to search by name (files) or by title or address (links).";
const LSI_4 = "Up to 50 per call (default 20): pass `nextCursor` back as `cursor` for the next page, until it is null.";

describe("descriptions", () => {
  it("list_note_references: the token description names space_file_download; the session one mentions neither create_transfer_token nor transfer tokens", async () => {
    const ctx = await buildCollabTestApp();
    const owner = await ctx.createUser({ email: `o-${randomUUID()}@example.com`, password: "correct-horse-battery" });
    const token = await descriptionOf(ctx.app, { token: (await seedTokenForUser(ctx.db, owner.id, "notes:read")).token }, "list_note_references");
    const sessionText = await descriptionOf(ctx.app, await session(owner.id), "list_note_references");

    expect(token).toBe([LNR_HEAD_1, LNR_HEAD_2, LNR_READ, LNR_TOKEN_FILE, LNR_LINK, LNR_PAGING].join(" "));
    expect(token).not.toContain("not_found");
    expect(token).toContain("`space_file_download`");
    expect(sessionText).toBe([LNR_HEAD_1, LNR_HEAD_2, LNR_READ, LNR_SESSION_FILE, LNR_LINK, LNR_PAGING].join(" "));
    expect(sessionText).not.toContain("create_transfer_token");
    expect(sessionText).not.toMatch(/token/i);
  });

  // One assertion per sentence, so dropping or rewording any single one goes red on its own line.
  for (const [label, sentence] of [
    ["what it lists", LNR_HEAD_1],
    ["inaccessible entries", LNR_HEAD_2],
    ["reading a referenced note", LNR_READ],
    ["downloading a file, also from another space", LNR_TOKEN_FILE],
    ["links are addresses", LNR_LINK],
    ["paging by offset", LNR_PAGING],
  ] as const) {
    it(`list_note_references token description: ${label}`, async () => {
      const { app, db } = await buildCollabTestApp();
      const user = await seedUser(db);
      expect(await descriptionOf(app, { token: (await seedTokenForUser(db, user.id, "notes:read")).token }, "list_note_references")).toContain(sentence);
    });
  }

  it("list_note_references without collaboration doesn't point at read_note_outline", async () => {
    const { app, db } = await buildTestApp();
    const user = await seedUser(db);
    const text = await descriptionOf(app, { token: (await seedTokenForUser(db, user.id, "notes:read")).token }, "list_note_references");
    expect(text).toBe([LNR_HEAD_1, LNR_HEAD_2, LNR_TOKEN_FILE, LNR_LINK, LNR_PAGING].join(" "));
    expect(text).not.toContain("read_note_outline");
  });

  it("list_space_items: one description for tokens and sessions, sentence by sentence, never naming a token", async () => {
    const { app, db } = await buildCollabTestApp();
    const user = await seedUser(db);
    const token = await descriptionOf(app, { token: (await seedTokenForUser(db, user.id, "notes:read")).token }, "list_space_items");
    expect(await descriptionOf(app, await session(user.id), "list_space_items")).toBe(token);
    for (const sentence of [LSI_1, LSI_2, LSI_3, LSI_4]) expect(token, sentence).toContain(sentence);
    expect(token).toBe([LSI_1, LSI_2, LSI_3, LSI_4].join(" "));
    expect(token).not.toMatch(/token/i);
  });
});
