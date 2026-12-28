import { randomUUID } from "node:crypto";
import { readFile, writeFile } from "node:fs/promises";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FastifyBaseLogger, FastifyInstance, LightMyRequestResponse } from "fastify";
import { asc, eq } from "drizzle-orm";
import type { PoolClient } from "pg";
import type { CopiedFileRef, NoteTransferResultDto } from "@knotebook/shared";
import type { VersionService } from "../src/collab/versions.js";
import { noopCollabHooks } from "../src/collab/hooks.js";
import type { Db } from "../src/db/index.js";
import { noteReferenceEvents, noteReferences, spaceItems } from "../src/db/schema.js";
import { transferGroupInTx } from "../src/groups/tx/delete-group.js";
import type { GroupRacePoint, GroupTestHook } from "../src/groups/test-hook.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { moveNoteToGroup } from "../src/notes/move-note.js";
import { searchNotesForUser } from "../src/notes/search-query.js";
import { addReferences, revertReferenceEvent } from "../src/references/service.js";
import { deleteSpaceItemInTx } from "../src/space-items/tx/library.js";
import { spaceLockKey } from "../src/storage/space.js";
import { createOrphanSweeper } from "../src/uploads/orphan-sweep.js";
import { uploadFilePath } from "../src/uploads/service.js";
import { imageDoc, seedDoc } from "./copy-helpers.js";
import { seedTokenForUser } from "./editing-helpers.js";
import { itemSegmentsOf, seedItemExtraction } from "./extraction-helpers.js";
import { seedFolder } from "./folder-helpers.js";
import { cookieOf, noteState, seedGroup, seedNote, seedRole, seedShare, seedUser, setMemberRole, waitForBlockedOrSettled } from "./group-helpers.js";
import { buildTestApp, freshLimiters } from "./helpers.js";
import { seedIndexedNote } from "./search-helpers.js";
import { filesIn, giveGroupQuota, giveUserQuota, quotaBody, seedAttachment } from "./storage-helpers.js";

type Space = { ownerId: string } | { groupId: string };
interface Ctx { app: FastifyInstance; db: Db; uploadsDir: string }

async function post(app: FastifyInstance, userId: string, url: string, payload: Record<string, unknown>): Promise<LightMyRequestResponse> {
  return app.inject({ method: "POST", url, cookies: await cookieOf(userId), payload });
}
const move = (ctx: Ctx, userId: string, noteId: string, groupId: string, over: Record<string, unknown> = {}) =>
  post(ctx.app, userId, `/api/notes/${noteId}/move`, { groupId, copyReferences: true, ...over });
const copy = (ctx: Ctx, userId: string, noteId: string, over: Record<string, unknown> = {}) =>
  post(ctx.app, userId, `/api/notes/${noteId}/copy`, { copyReferences: true, ...over });
const copiesOf = (res: LightMyRequestResponse) => {
  const out = (res.json() as NoteTransferResultDto).referenceCopies;
  if (out === undefined) throw new Error(`no referenceCopies: ${res.statusCode} ${res.body}`);
  return out;
};

async function seedFile(ctx: Ctx, space: Space, over: { size?: number; fileName?: string } = {}): Promise<string> {
  const [r] = await ctx.db.insert(spaceItems)
    .values({ ...space, kind: "file", fileName: over.fileName ?? "a.pdf", mime: "application/pdf", size: over.size ?? 10 })
    .returning({ id: spaceItems.id });
  await writeFile(uploadFilePath(ctx.uploadsDir, r!.id), `bytes of ${r!.id}`);
  return r!.id;
}
async function seedLink(db: Db, space: Space, url: string, title: string | null = null): Promise<string> {
  const [r] = await db.insert(spaceItems).values({ ...space, kind: "link", url, title }).returning({ id: spaceItems.id });
  return r!.id;
}
let clock = 0;
/** A minute apart, so their order is known. */
async function reference(db: Db, noteId: string, target: { item: string } | { note: string }): Promise<string> {
  const [r] = await db.insert(noteReferences)
    .values({ noteId, ...("item" in target ? { targetItemId: target.item } : { targetNoteId: target.note }), addedAt: new Date(Date.UTC(2020, 0, 1) + 60_000 * clock++) })
    .returning({ id: noteReferences.id });
  return r!.id;
}
const refsOf = (db: Db, noteId: string) =>
  db.select().from(noteReferences).where(eq(noteReferences.noteId, noteId)).orderBy(asc(noteReferences.addedAt), asc(noteReferences.id));
const targetsOf = async (db: Db, noteId: string) => (await refsOf(db, noteId)).map(r => r.targetItemId ?? r.targetNoteId);
const eventsOf = (db: Db, noteId: string) => db.select().from(noteReferenceEvents).where(eq(noteReferenceEvents.noteId, noteId));
const libraryOf = (db: Db, space: Space) =>
  db.select().from(spaceItems).where("ownerId" in space ? eq(spaceItems.ownerId, space.ownerId) : eq(spaceItems.groupId, space.groupId));
const fileOf = async (ctx: Ctx, userId: string, itemId: string) =>
  ctx.app.inject({ method: "GET", url: `/api/space-items/${itemId}/file`, cookies: await cookieOf(userId) });

/** Every file row has its file, and no file is left without a row. */
async function expectFilesMatchRows(ctx: Ctx): Promise<void> {
  const { rows } = await ctx.db.$client.query("select id from space_items where kind = 'file' union all select id from uploads");
  expect(await filesIn(ctx.uploadsDir)).toEqual(rows.map(r => r.id as string).sort());
}

/** Everything a refused move or copy must leave as it was. */
async function snapshot(ctx: Ctx, noteId: string) {
  const { rows } = await ctx.db.$client.query("select id, owner_id, group_id from notes order by id");
  const items = await ctx.db.select().from(spaceItems).orderBy(asc(spaceItems.id));
  return { note: await noteState(ctx.db.$client, noteId), notes: rows, items, refs: await refsOf(ctx.db, noteId), events: await eventsOf(ctx.db, noteId), files: await filesIn(ctx.uploadsDir) };
}

async function scene(overrides: Parameters<typeof buildTestApp>[0] = {}) {
  const ctx = await buildTestApp(overrides);
  const [alice, bob] = [await seedUser(ctx.db), await seedUser(ctx.db)];
  const group = await seedGroup(ctx.db, "G", [{ userId: alice.id, role: "admin" }, { userId: bob.id, role: "member" }]);
  const note = (await seedNote(ctx.db, { ownerId: alice.id })).id;
  return { ...ctx, alice, bob, group, note };
}

const pending: Array<Promise<unknown>> = [];
afterEach(async () => {
  await Promise.allSettled(pending.splice(0));
});

/** Runs `fire` once at `point` and waits until it is blocked on a lock or done. */
function interleaver(point: GroupRacePoint) {
  const state: { db?: Db; fire?: () => Promise<unknown>; other?: Promise<unknown>; interleave?: string } = {};
  const hook: GroupTestHook = async p => {
    if (p !== point || state.fire === undefined || state.other !== undefined) return;
    state.other = state.fire();
    pending.push(state.other.catch(() => {}));
    state.interleave = await waitForBlockedOrSettled(state.db!.$client, state.other);
  };
  return { state, hook };
}

describe("moving a note with its references", () => {
  it("files and links come along, a referenced note and an unreadable item stay as they are, and another member can open the file only afterwards", async () => {
    const s = await scene();
    const { db, alice, bob, group, note } = s;
    const outside = await seedGroup(db, "Outside", []);
    const file = await seedFile(s, { ownerId: alice.id }, { size: 30, fileName: "plan.pdf" });
    const link = await seedLink(db, { ownerId: alice.id }, "https://a.example/", "A");
    const other = (await seedNote(db, { ownerId: alice.id })).id;
    const hidden = await seedFile(s, { groupId: outside.id });
    for (const t of [{ item: file }, { note: other }, { item: hidden }, { item: link }]) await reference(db, note, t);
    const before = await refsOf(db, note);
    const mine = await libraryOf(db, { ownerId: alice.id });
    expect((await fileOf(s, bob.id, file)).statusCode).toBe(403);

    const res = await move(s, alice.id, note, group.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toMatchObject({ id: note, groupId: group.id });
    const library = await libraryOf(db, { groupId: group.id });
    const [copied, copiedLink] = [library.find(i => i.kind === "file")!, library.find(i => i.kind === "link")!];
    expect(library).toHaveLength(2);
    expect(copied).toMatchObject({ createdBy: alice.id, size: 30, fileName: "plan.pdf" });
    expect(copiedLink).toMatchObject({ createdBy: alice.id, url: "https://a.example/", title: "A" });
    expect(copiesOf(res)).toEqual({ files: [{ fromItemId: file, toItemId: copied.id }], linkItemIds: [copiedLink.id], left: 1 });
    expect(await refsOf(db, note)).toEqual([{ ...before[0], targetItemId: copied.id }, before[1], before[2], { ...before[3], targetItemId: copiedLink.id }]);
    expect((await eventsOf(db, note)).map(e => [e.action, e.source, e.userId, e.targetId]).sort()).toEqual(
      [["add", "web", alice.id, copied.id], ["add", "web", alice.id, copiedLink.id]].sort(),
    );
    expect(await libraryOf(db, { ownerId: alice.id })).toEqual(mine);
    const opened = await fileOf(s, bob.id, copied.id);
    expect(opened.statusCode).toBe(200);
    expect(opened.body).toBe(`bytes of ${file}`);
    expect((await fileOf(s, bob.id, file)).statusCode).toBe(403);
    await expectFilesMatchRows(s);
  });

  it("without the field, or with it false, the reply has no extra key and nothing about the references changes", async () => {
    const s = await scene();
    const { db, alice, group } = s;
    const file = await seedFile(s, { ownerId: alice.id });
    for (const over of [{ copyReferences: undefined }, { copyReferences: false }]) {
      const note = (await seedNote(db, { ownerId: alice.id })).id;
      await reference(db, note, { item: file });
      const before = await refsOf(db, note);
      const moved = await move(s, alice.id, note, group.id, over);
      expect(moved.statusCode).toBe(200);
      const copied = await copy(s, alice.id, note, over);
      expect(copied.statusCode).toBe(201);
      for (const res of [moved, copied]) expect(res.json()).not.toHaveProperty("referenceCopies");
      expect(await refsOf(db, note)).toEqual(before);
      expect(await targetsOf(db, copied.json().id)).toEqual([file]);
      expect(await eventsOf(db, note)).toEqual([]);
    }
    expect(await libraryOf(db, { groupId: group.id })).toEqual([]);
  });

  it("refuses unknown shapes of the two fields", async () => {
    const s = await scene();
    const pair = { fromItemId: randomUUID(), toItemId: randomUUID() };
    for (const over of [
      { copyReferences: "yes" }, { copyReferences: undefined, reuseCopies: [pair] }, { copyReferences: false, reuseCopies: [] }, { reuseCopies: [{ ...pair, toItemId: "x" }] },
      { reuseCopies: [{ ...pair, extra: 1 }] }, { reuseCopies: Array.from({ length: 1001 }, () => pair) },
    ]) {
      for (const res of [await move(s, s.alice.id, s.note, s.group.id, over), await copy(s, s.alice.id, s.note, over)]) {
        expect([res.statusCode, res.json().error.code]).toEqual([400, "invalid_body"]);
      }
    }
    expect((await copy(s, s.alice.id, s.note, { reuseCopies: Array.from({ length: 1000 }, () => pair) })).statusCode).toBe(201);
  });

  it("notes moved one after another share one copy through reuseCopies, and its size counts once", async () => {
    const s = await scene();
    const { db, alice, group, note } = s;
    const second = (await seedNote(db, { ownerId: alice.id })).id;
    const file = await seedFile(s, { ownerId: alice.id }, { size: 60 });
    for (const n of [note, second]) await reference(db, n, { item: file });
    await giveGroupQuota(db, group.id, 60);
    const first = copiesOf(await move(s, alice.id, note, group.id));
    const res = await move(s, alice.id, second, group.id, { reuseCopies: first.files });
    expect(res.statusCode, res.body).toBe(200);
    expect(copiesOf(res)).toEqual({ files: first.files, linkItemIds: [], left: 0 });
    expect((await libraryOf(db, { groupId: group.id })).map(i => [i.id, i.size])).toEqual([[first.files[0]!.toItemId, 60]]);
    expect(await targetsOf(db, second)).toEqual([first.files[0]!.toItemId]);
    await expectFilesMatchRows(s);
  });

  it("a member finds the moved note by the file's name and by its text", async () => {
    const s = await scene();
    const { db, alice, bob, group } = s;
    const note = await seedIndexedNote(db, { ownerId: alice.id }, "Plain title", [{ id: "p", text: "nothing" }]);
    const file = await seedFile(s, { ownerId: alice.id }, { fileName: "wrenname.pdf" });
    await seedItemExtraction(db, file, { status: "done", segments: [{ number: 1, source: "text_layer", text: "the kestrelword clause" }] });
    await reference(db, note.id, { item: file });
    expect((await move(s, alice.id, note.id, group.id)).statusCode).toBe(200);
    for (const word of ["wrenname", "kestrelword"]) {
      const found = await searchNotesForUser(db, { userId: bob.id, terms: [word], mode: "all", limit: 20, includeAttachments: true });
      expect(found.rows.map(r => r.id), word).toEqual([note.id]);
    }
  });

  it("an agent's earlier addition can still be reverted after the move: the reference to the copy goes, the copy stays", async () => {
    const s = await scene();
    const { db, alice, group, note } = s;
    const { tokenId } = await seedTokenForUser(db, alice.id);
    const file = await seedFile(s, { ownerId: alice.id });
    const added = await addReferences({ db, storageLockTimeoutMs: 5000 }, {
      noteId: note, actor: { userId: alice.id, tokenId, agentLabel: "helper", source: "mcp" }, targets: [{ kind: "item", itemId: file }],
    });
    expect(added.ok).toBe(true);
    const [event] = await eventsOf(db, note);
    const { files } = copiesOf(await move(s, alice.id, note, group.id));
    expect(await targetsOf(db, note)).toEqual([files[0]!.toItemId]);
    const reverted = await revertReferenceEvent({ db }, { noteId: note, eventId: event!.id, actor: { userId: alice.id, tokenId: null, agentLabel: null, source: "web" } });
    expect(reverted).toMatchObject({ ok: true });
    expect(await refsOf(db, note)).toEqual([]);
    expect((await libraryOf(db, { groupId: group.id })).map(i => i.id)).toEqual([files[0]!.toItemId]);
    await expectFilesMatchRows(s);
  });
});

describe("copying a note with its references", () => {
  it("into a group: the copy points at copies, with no log; the source keeps its references", async () => {
    const s = await scene();
    const { db, alice, group, note } = s;
    const file = await seedFile(s, { ownerId: alice.id });
    const mine = await seedLink(db, { ownerId: alice.id }, "https://same.example/", "Mine");
    const theirs = await seedLink(db, { groupId: group.id }, "https://same.example/", "Theirs");
    const outside = await seedGroup(db, "Outside", []);
    const hidden = await seedFile(s, { groupId: outside.id });
    const other = (await seedNote(db, { ownerId: alice.id })).id;
    // The two links have one address: the copy must reference the group's row once.
    for (const t of [{ item: file }, { item: mine }, { item: theirs }, { item: hidden }, { note: other }]) await reference(db, note, t);
    const before = await refsOf(db, note);
    const res = await copy(s, alice.id, note, { groupId: group.id });
    expect(res.statusCode, res.body).toBe(201);
    const out = copiesOf(res);
    expect(out).toEqual({ files: [{ fromItemId: file, toItemId: expect.any(String) }], linkItemIds: [theirs], left: 1 });
    const id = res.json().id as string;
    expect((await targetsOf(db, id)).sort()).toEqual([out.files[0]!.toItemId, theirs, hidden, other].sort());
    expect(await eventsOf(db, id)).toEqual([]);
    expect(await refsOf(db, note)).toEqual(before);
    expect(await eventsOf(db, note)).toEqual([]);
    expect(await libraryOf(db, { groupId: group.id })).toHaveLength(2);
    await expectFilesMatchRows(s);
  });

  it("a viewer of a shared note copies its files, with their text, into their own library", async () => {
    const s = await scene();
    const { db, alice, note } = s;
    const carol = await seedUser(db);
    await seedShare(db, note, carol.id, "viewer");
    const file = await seedFile(s, { ownerId: alice.id });
    await seedItemExtraction(db, file, { status: "done", segments: [{ number: 1, source: "text_layer", text: "page text" }] });
    await reference(db, note, { item: file });
    const res = await copy(s, carol.id, note);
    expect(res.statusCode, res.body).toBe(201);
    const [mine] = await libraryOf(db, { ownerId: carol.id });
    expect(copiesOf(res)).toEqual({ files: [{ fromItemId: file, toItemId: mine!.id }], linkItemIds: [], left: 0 });
    expect(await targetsOf(db, res.json().id)).toEqual([mine!.id]);
    expect((await fileOf(s, carol.id, mine!.id)).body).toBe(`bytes of ${file}`);
    expect((await itemSegmentsOf(db.$client, mine!.id)).map(x => x.text)).toEqual(["page text"]);
  });

  it("out of a group into the person's own library, sharing a copy between two notes; the same space copies nothing", async () => {
    const s = await scene();
    const { db, bob, group } = s;
    const file = await seedFile(s, { groupId: group.id });
    const sources = [(await seedNote(db, { groupId: group.id })).id, (await seedNote(db, { groupId: group.id })).id];
    for (const n of sources) await reference(db, n, { item: file });
    let reuse: CopiedFileRef[] = [];
    for (const n of sources) reuse = copiesOf(await copy(s, bob.id, n, { reuseCopies: reuse })).files;
    expect((await libraryOf(db, { ownerId: bob.id })).map(i => i.id)).toEqual([reuse[0]!.toItemId]);
    const same = await copy(s, bob.id, sources[0]!, { groupId: group.id });
    expect(copiesOf(same)).toEqual({ files: [], linkItemIds: [], left: 0 });
    expect(await targetsOf(db, same.json().id)).toEqual([file]);
    await expectFilesMatchRows(s);
  });

  it("attachments and referenced files are charged to the upload limit together, or not at all", async () => {
    const upload = new FixedWindowLimiter({ limit: 3, windowMs: 600_000 });
    const s = await scene({ limiters: freshLimiters({ upload }) });
    const { db, alice, group, note } = s;
    const attachments = [await seedAttachment(db, s.uploadsDir, note, alice.id, 20), await seedAttachment(db, s.uploadsDir, note, alice.id, 20)];
    await seedDoc(db, note, imageDoc(attachments.map(id => `/api/uploads/${id}`)));
    await reference(db, note, { item: await seedFile(s, { ownerId: alice.id }, { size: 60 }) });
    await giveGroupQuota(db, group.id, 99);
    const before = await snapshot(s, note);
    const full = await copy(s, alice.id, note, { groupId: group.id });
    expect(full.statusCode).toBe(409);
    expect(full.json()).toEqual(quotaBody({ incomingBytes: 100, usedBytes: 0, quotaBytes: 99 }));
    expect(await snapshot(s, note)).toEqual(before);
    await giveGroupQuota(db, group.id, 100);
    const ok = await copy(s, alice.id, note, { groupId: group.id });
    expect(ok.statusCode, ok.body).toBe(201);
    expect(upload.consume(alice.id)).toBe(false);
    const limited = await copy(s, alice.id, note);
    expect([limited.statusCode, limited.json().error.code]).toEqual([429, "too_many_requests"]);
    await expectFilesMatchRows(s);
  });

  it("an attachment missing on disk doesn't count toward the room: a copy that fits without it goes through", async () => {
    const s = await scene();
    const { db, alice, group, note } = s;
    const gone = await seedAttachment(db, s.uploadsDir, note, alice.id, 50, { noFile: true });
    await seedDoc(db, note, imageDoc([`/api/uploads/${gone}`]));
    await reference(db, note, { item: await seedFile(s, { ownerId: alice.id }, { size: 60 }) });
    await giveGroupQuota(db, group.id, 60);
    const res = await copy(s, alice.id, note, { groupId: group.id });
    expect(res.statusCode, res.body).toBe(201);
    expect(copiesOf(res).files).toHaveLength(1);
  });

  it("a personal storage limit counts the copied files", async () => {
    const s = await scene();
    const { db, bob, group } = s;
    const note = (await seedNote(db, { groupId: group.id })).id;
    await reference(db, note, { item: await seedFile(s, { groupId: group.id }, { size: 60 }) });
    await giveUserQuota(db, bob.id, 59);
    expect((await copy(s, bob.id, note)).statusCode).toBe(409);
    await giveUserQuota(db, bob.id, 60);
    expect((await copy(s, bob.id, note)).statusCode).toBe(201);
    expect((await copy(s, bob.id, note)).statusCode).toBe(409);
    await expectFilesMatchRows(s);
  });
});

describe("refusals leave everything as it was", () => {
  it("a role without the library gets 403 with the option, and moves the note without it", async () => {
    const s = await scene();
    const { db, bob, group } = s;
    const note = (await seedNote(db, { ownerId: bob.id })).id;
    await reference(db, note, { item: await seedFile(s, { ownerId: bob.id }) });
    await setMemberRole(db, group.id, bob.id, await seedRole(db, group.id, "Create", { canRead: true, canCreate: true }));
    const before = await snapshot(s, note);
    for (const res of [await move(s, bob.id, note, group.id), await copy(s, bob.id, note, { groupId: group.id })]) {
      expect([res.statusCode, res.json().error.code]).toEqual([403, "forbidden"]);
    }
    expect(await snapshot(s, note)).toEqual(before);
    expect((await move(s, bob.id, note, group.id, { copyReferences: undefined })).statusCode).toBe(200);
  });

  it("the option doesn't change the answer for someone who may not put the note there", async () => {
    const s = await scene();
    const { db, bob, group } = s;
    const note = (await seedNote(db, { ownerId: bob.id })).id;
    await reference(db, note, { item: await seedFile(s, { ownerId: bob.id }) });
    const outside = await seedGroup(db, "Outside", []);
    const folder = (await seedFolder(db, { group: group.id })).id;
    const readOnly = await seedRole(db, group.id, "Read", { canRead: true });
    const createOnly = await seedRole(db, group.id, "Create", { canRead: true, canCreate: true });
    const before = await snapshot(s, note);
    const cases: Array<[string, Record<string, unknown>, string, [number, string]]> = [
      [outside.id, {}, readOnly, [404, "group_not_found"]],
      [randomUUID(), {}, readOnly, [404, "group_not_found"]],
      ["nope", {}, readOnly, [404, "group_not_found"]],
      [group.id, {}, readOnly, [404, "group_not_found"]],
      [group.id, { folderId: folder }, readOnly, [404, "group_not_found"]],
      [group.id, { folderId: folder }, createOnly, [403, "forbidden"]],
    ];
    for (const [groupId, over, role, expected] of cases) {
      await setMemberRole(db, group.id, bob.id, role);
      const senders = [
        (o: Record<string, unknown>) => move(s, bob.id, note, groupId, o),
        (o: Record<string, unknown>) => copy(s, bob.id, note, { groupId, ...o }),
      ];
      for (const send of senders) {
        const [withOption, without] = [await send(over), await send({ ...over, copyReferences: undefined })];
        expect([withOption.statusCode, withOption.json().error.code]).toEqual(expected);
        expect(withOption.json()).toEqual(without.json());
      }
    }
    expect(await snapshot(s, note)).toEqual(before);
  });

  it("attachments that fit alone but not with the files: 409, the note stays personal and no file is left", async () => {
    const s = await scene();
    const { db, alice, group, note } = s;
    await seedAttachment(db, s.uploadsDir, note, alice.id, 50);
    await reference(db, note, { item: await seedFile(s, { ownerId: alice.id }, { size: 51 }) });
    await giveGroupQuota(db, group.id, 100);
    const before = await snapshot(s, note);
    const res = await move(s, alice.id, note, group.id);
    expect(res.statusCode).toBe(409);
    expect(res.json()).toEqual(quotaBody({ incomingBytes: 101, usedBytes: 0, quotaBytes: 100 }));
    expect(await snapshot(s, note)).toEqual(before);
    expect((await move(s, alice.id, note, group.id, { copyReferences: undefined })).statusCode).toBe(200);
  });

  for (const action of ["move", "copy"] as const) {
    it(`${action}: room taken between the check and the lock is a 409 from inside the transaction, with no file left`, async () => {
      const holder: { fill?: () => Promise<unknown> } = {};
      const s = await scene({ groupTestHook: async p => { if (p === "note-move-authorized" || p === "note-copy-authorized") await holder.fill?.(); } });
      const { db, alice, group, note } = s;
      await reference(db, note, { item: await seedFile(s, { ownerId: alice.id }, { size: 60 }) });
      await giveGroupQuota(db, group.id, 100);
      const taken = (await seedNote(db, { groupId: group.id })).id;
      const before = await snapshot(s, note);
      holder.fill = () => seedAttachment(db, s.uploadsDir, taken, alice.id, 41, { noFile: true });
      const res = action === "move" ? await move(s, alice.id, note, group.id) : await copy(s, alice.id, note, { groupId: group.id });
      expect(res.statusCode).toBe(409);
      expect(res.json()).toEqual(quotaBody({ incomingBytes: 60, usedBytes: 41, quotaBytes: 100 }));
      expect(await snapshot(s, note)).toEqual(before);
    });
  }

  it("over the upload limit a move is refused with 429 and nothing moves", async () => {
    const s = await scene({ limiters: freshLimiters({ upload: new FixedWindowLimiter({ limit: 1, windowMs: 600_000 }) }) });
    const { db, alice, group, note } = s;
    await reference(db, note, { item: await seedFile(s, { ownerId: alice.id }) });
    const other = (await seedNote(db, { ownerId: alice.id })).id;
    await reference(db, other, { item: await seedFile(s, { ownerId: alice.id }) });
    expect((await move(s, alice.id, note, group.id)).statusCode).toBe(200);
    const before = await snapshot(s, other);
    const res = await move(s, alice.id, other, group.id);
    expect(res.statusCode).toBe(429);
    expect(res.json()).toEqual({ error: { code: "too_many_requests", message: "Too many requests. Wait a moment and try again." } });
    expect(await snapshot(s, other)).toEqual(before);
  });

  it("a file referenced after the preparation is never forgotten: the request is refused as busy and works when sent again", async () => {
    const holder: { add?: () => Promise<unknown> } = {};
    const s = await scene({ groupTestHook: async p => { if (p === "note-move-authorized" || p === "note-copy-authorized") await holder.add?.(); } });
    const { db, alice, group, note } = s;
    await reference(db, note, { item: await seedFile(s, { ownerId: alice.id }) });
    for (const send of [() => copy(s, alice.id, note, { groupId: group.id }), () => move(s, alice.id, note, group.id)]) {
      const late = await seedFile(s, { ownerId: alice.id });
      holder.add = () => reference(db, note, { item: late });
      const files = await filesIn(s.uploadsDir);
      const res = await send();
      expect([res.statusCode, res.json().error.code]).toEqual([409, "server_busy"]);
      expect(await filesIn(s.uploadsDir)).toEqual(files);
      expect((await noteState(db.$client, note)).owner_id).toBe(alice.id);
      holder.add = undefined;
    }
    expect(copiesOf(await move(s, alice.id, note, group.id)).files).toHaveLength(3);
    await expectFilesMatchRows(s);
  });

  it("a move whose token was revoked meanwhile is unauthorized and leaves nothing behind", async () => {
    const s = await scene();
    const { db, alice, group, note } = s;
    await reference(db, note, { item: await seedFile(s, { ownerId: alice.id }) });
    const before = await snapshot(s, note);
    const log = { warn: vi.fn(), error: vi.fn() } as unknown as FastifyBaseLogger;
    const files = { uploadsDir: s.uploadsDir, log, uploadLimiter: new FixedWindowLimiter({ limit: 10, windowMs: 600_000 }) };
    const relocated = vi.fn();
    const deps = { db, collabHooks: noopCollabHooks, versions: { relocated } as unknown as VersionService, storageLockTimeoutMs: 5000 };
    const input = {
      noteId: note, userId: alice.id, userHandle: alice.handle, groupId: group.id,
      copyReferences: { reuse: [], actor: { userId: alice.id, tokenId: randomUUID(), agentLabel: null, source: "mcp" as const } },
    };
    expect(await moveNoteToGroup({ ...deps, files }, input)).toMatchObject({ kind: "aborted", err: { status: 401, errCode: "unauthorized" } });
    expect(await snapshot(s, note)).toEqual(before);
    await expect(moveNoteToGroup(deps, input)).rejects.toThrow("`files` is required");
    expect(relocated).not.toHaveBeenCalled();
  });
});

describe("a move or copy that fails part-way", () => {
  const POINTS: Array<["move" | "copy", GroupRacePoint]> = [
    ["move", "note-move-locked"], ["move", "storage-space-locked"], ["move", "note-move-slug-candidate"],
    ["copy", "note-copy-files-copied"], ["copy", "note-copy-references-read"], ["copy", "note-copy-locked"], ["copy", "storage-space-locked"],
  ];
  for (const [action, point] of POINTS) {
    it(`${action} failing at ${point}: busy, and rows and files are as before`, async () => {
      const s = await scene({ groupTestHook: async p => { if (p === point) throw Object.assign(new Error("x"), { code: "40P01" }); } });
      const { db, alice, group, note } = s;
      await reference(db, note, { item: await seedFile(s, { ownerId: alice.id }) });
      await reference(db, note, { item: await seedLink(db, { ownerId: alice.id }, "https://a.example/") });
      const before = await snapshot(s, note);
      const res = action === "move" ? await move(s, alice.id, note, group.id) : await copy(s, alice.id, note, { groupId: group.id });
      expect([res.statusCode, res.json().error.code]).toEqual([409, "server_busy"]);
      expect(await snapshot(s, note)).toEqual(before);
    });
  }

  it("copy failing before the transaction starts removes the files whatever the error", async () => {
    const s = await scene({ groupTestHook: async p => { if (p === "note-copy-files-copied") throw new Error("disk"); } });
    const { db, alice, group, note } = s;
    await reference(db, note, { item: await seedFile(s, { ownerId: alice.id }) });
    const before = await snapshot(s, note);
    expect((await copy(s, alice.id, note, { groupId: group.id })).statusCode).toBe(500);
    expect(await snapshot(s, note)).toEqual(before);
  });

  /** Raises `code` when a library row is inserted, or at COMMIT. */
  const failNewItems = (db: Db, code: string, atCommit: boolean) => db.$client.query(`
    create function kb_test_fail_item() returns trigger language plpgsql as $$ begin raise exception using errcode = '${code}', message = 'forced'; end $$;
    create constraint trigger kb_test_fail_item after insert on space_items ${atCommit ? "deferrable initially deferred" : ""} for each row execute function kb_test_fail_item();`);

  for (const atCommit of [false, true]) {
    it(`an error ${atCommit ? "at commit" : "after the rows are written"} removes the files`, async () => {
      const s = await scene();
      const { db, alice, group, note } = s;
      await reference(db, note, { item: await seedFile(s, { ownerId: alice.id }) });
      await failNewItems(db, "23514", atCommit);
      const before = await snapshot(s, note);
      expect((await move(s, alice.id, note, group.id)).statusCode).toBe(500);
      expect((await copy(s, alice.id, note, { groupId: group.id })).statusCode).toBe(500);
      expect(await snapshot(s, note)).toEqual(before);
    });
  }

  it("a connection error at commit leaves the outcome unknown: the files stay, and the orphan sweep removes them after its grace period", async () => {
    const s = await scene();
    const { db, alice, group, note } = s;
    const originals = [await seedFile(s, { ownerId: alice.id }), await seedFile(s, { ownerId: alice.id })];
    await reference(db, note, { item: originals[0]! });
    await failNewItems(db, "08006", true);
    const { files: filesBefore, ...rowsBefore } = await snapshot(s, note);
    expect((await move(s, alice.id, note, group.id)).statusCode).toBe(500);
    const { files, ...rows } = await snapshot(s, note);
    expect(rows).toEqual(rowsBefore);
    expect(files).toHaveLength(3);
    const log = { info: vi.fn(), warn: vi.fn() } as unknown as FastifyBaseLogger;
    const sweepIn = (hours: number) => createOrphanSweeper({ db, log, uploadsDir: s.uploadsDir, now: () => Date.now() + hours * 3_600_000 }).runOnce();
    expect(await sweepIn(23)).toMatchObject({ deleted: 0 });
    expect(await sweepIn(25)).toMatchObject({ deleted: 1 });
    expect(await filesIn(s.uploadsDir)).toEqual(filesBefore);
    expect(await readFile(uploadFilePath(s.uploadsDir, originals[0]!), "utf8")).toBe(`bytes of ${originals[0]}`);
  });

  it("a copy whose COMMIT succeeded but whose answer was lost keeps its attachments and library files", async () => {
    const s = await scene();
    const { db, alice, group, note } = s;
    const attachment = await seedAttachment(db, s.uploadsDir, note, alice.id, 12);
    await seedDoc(db, note, imageDoc([`/api/uploads/${attachment}`]));
    await reference(db, note, { item: await seedFile(s, { ownerId: alice.id }) });
    const pool = db.$client;
    pool.on("error", () => {});
    const connect = pool.connect.bind(pool) as () => Promise<PoolClient>;
    let lost = 0;
    vi.spyOn(pool, "connect").mockImplementation((async (...args: unknown[]) => {
      if (args.length > 0) return (connect as (...a: unknown[]) => unknown)(...args);
      const client = await connect();
      client.on("error", () => {});
      const query = client.query.bind(client) as (...a: unknown[]) => Promise<unknown>;
      let copying = false;
      client.query = (async (q: string | { text: string }, ...rest: unknown[]) => {
        const text = typeof q === "string" ? q : q.text;
        if (text.startsWith('insert into "notes"')) copying = true;
        const result = await query(q, ...rest);
        if (text !== "commit" || !copying) return result;
        lost++;
        (client as unknown as { connection: { stream: { destroy(): void } } }).connection.stream.destroy();
        throw new Error("Connection terminated unexpectedly");
      }) as typeof client.query;
      return client;
    }) as typeof pool.connect);
    expect((await copy(s, alice.id, note, { groupId: group.id })).statusCode).toBe(500);
    vi.restoreAllMocks();
    expect(lost).toBe(1);
    expect(await libraryOf(db, { groupId: group.id })).toHaveLength(1);
    expect(await filesIn(s.uploadsDir)).toHaveLength(4);
    await expectFilesMatchRows(s);
  });

  it("the group's own link deleted right before a reference points at it answers busy, for a move and for a copy", async () => {
    const s = await scene();
    const { db, alice, group, note } = s;
    await reference(db, note, { item: await seedLink(db, { ownerId: alice.id }, "https://a.example/") });
    const theirs = await seedLink(db, { groupId: group.id }, "https://a.example/");
    await db.$client.query(`
      create function kb_test_drop_link() returns trigger language plpgsql as $$ begin delete from space_items where id = new.target_item_id and id = '${theirs}'; return new; end $$;
      create trigger kb_test_drop_link before insert or update on note_references for each row execute function kb_test_drop_link();`);
    const before = await snapshot(s, note);
    for (const res of [await move(s, alice.id, note, group.id), await copy(s, alice.id, note, { groupId: group.id })]) {
      expect([res.statusCode, res.json().error.code]).toEqual([409, "server_busy"]);
    }
    expect(await snapshot(s, note)).toEqual(before);
  });
});

describe("concurrency", () => {
  const RACE = { storageLockTimeoutMs: 60_000 };

  it("two moves into the last room: the second waits for the space lock and is refused with no file left", async () => {
    const { state, hook } = interleaver("storage-space-locked");
    const s = await scene({ ...RACE, groupTestHook: hook });
    const { db, alice, bob, group, note } = s;
    const bobs = (await seedNote(db, { ownerId: bob.id })).id;
    await reference(db, note, { item: await seedFile(s, { ownerId: alice.id }, { size: 60 }) });
    await reference(db, bobs, { item: await seedFile(s, { ownerId: bob.id }, { size: 60 }) });
    await giveGroupQuota(db, group.id, 100);
    const bobsRefs = await refsOf(db, bobs);
    Object.assign(state, { db, fire: () => move(s, bob.id, bobs, group.id) });
    const first = await move(s, alice.id, note, group.id);
    const second = (await state.other) as LightMyRequestResponse;
    expect(state.interleave).toBe("blocked");
    expect(first.statusCode, first.body).toBe(200);
    expect([second.statusCode, second.json().error.code]).toEqual([409, "storage_quota_exceeded"]);
    expect(await refsOf(db, bobs)).toEqual(bobsRefs);
    expect((await noteState(db.$client, bobs)).owner_id).toBe(bob.id);
    await expectFilesMatchRows(s);
  });

  for (const action of ["move", "copy"] as const) {
    it(`${action}: two bringing the same new address at once end in one link`, async () => {
      const { state, hook } = interleaver("storage-space-locked");
      const s = await scene({ ...RACE, groupTestHook: hook });
      const { db, alice, bob, group, note } = s;
      const bobs = (await seedNote(db, { ownerId: bob.id })).id;
      await reference(db, note, { item: await seedLink(db, { ownerId: alice.id }, "https://a.example/", "Alice") });
      await reference(db, bobs, { item: await seedLink(db, { ownerId: bob.id }, "https://a.example/", "Bob") });
      const send = (userId: string, id: string) => (action === "move" ? move(s, userId, id, group.id) : copy(s, userId, id, { groupId: group.id }));
      Object.assign(state, { db, fire: () => send(bob.id, bobs) });
      const first = await send(alice.id, note);
      expect(state.interleave).toBe("blocked");
      const second = (await state.other) as LightMyRequestResponse;
      const [link, ...more] = await libraryOf(db, { groupId: group.id });
      expect(more).toEqual([]);
      expect(link!.title).toBe("Alice");
      for (const res of [first, second]) expect(copiesOf(res).linkItemIds).toEqual([link!.id]);
    });

    it(`${action}: deleting a third group in transfer mode waits for the items being copied, and both commit`, async () => {
      const { state, hook } = interleaver(action === "move" ? "note-move-locked" : "note-copy-locked");
      const s = await scene({ ...RACE, groupTestHook: hook });
      const { db, alice, group, note } = s;
      const third = await seedGroup(db, "Third", [{ userId: alice.id, role: "admin" }]);
      const items = [await seedFile(s, { groupId: third.id }), await seedLink(db, { groupId: third.id }, "https://a.example/"), await seedFile(s, { groupId: third.id })];
      for (const item of items) await reference(db, note, { item });
      Object.assign(state, {
        db,
        fire: () => db.transaction(tx => transferGroupInTx(tx, { groupId: third.id, transferTo: alice.id, by: alice.id, fallbackFolderName: "F", lockTimeoutMs: 60_000 })),
      });
      const res = action === "move" ? await move(s, alice.id, note, group.id) : await copy(s, alice.id, note, { groupId: group.id });
      expect(res.statusCode, res.body).toBe(action === "move" ? 200 : 201);
      expect(state.interleave).toBe("blocked");
      expect(await state.other).toMatchObject({ noteIds: [] });
      const out = copiesOf(res);
      expect(out.files.map(f => f.fromItemId).sort()).toEqual([items[0]!, items[2]!].sort());
      expect((await targetsOf(db, res.json().id)).sort()).toEqual([...out.files.map(f => f.toItemId), ...out.linkItemIds].sort());
      expect((await libraryOf(db, { ownerId: alice.id })).map(i => i.id).sort()).toEqual([...items].sort());
      await expectFilesMatchRows(s);
    });

    it(`${action}: the items are locked before the target's space lock, like deleting a group or an account does`, async () => {
      const s = await scene(RACE);
      const { db, alice, group, note } = s;
      const file = await seedFile(s, { ownerId: alice.id });
      await reference(db, note, { item: file });
      const holder = await db.$client.connect();
      try {
        await holder.query("begin");
        await holder.query("select id from space_items where id = $1 for update", [file]);
        const running = action === "move" ? move(s, alice.id, note, group.id) : copy(s, alice.id, note, { groupId: group.id });
        pending.push(running.catch(() => {}));
        expect(await waitForBlockedOrSettled(db.$client, running)).toBe("blocked");
        await holder.query("set local lock_timeout = '2s'");
        await holder.query("select pg_advisory_xact_lock(hashtextextended($1::text, 0))", [spaceLockKey({ kind: "group", id: group.id })]);
        await holder.query("commit");
        expect((await running).statusCode).toBe(action === "move" ? 200 : 201);
      } finally {
        await holder.query("rollback").catch(() => {});
        holder.release();
      }
    });
  }

  it("several items are locked in ascending id, like deleting a group or an account does", async () => {
    const s = await scene(RACE);
    const { db, alice, group, note } = s;
    const ids = [await seedFile(s, { ownerId: alice.id }), await seedFile(s, { ownerId: alice.id })].sort();
    for (const item of ids) await reference(db, note, { item });
    const holder = await db.$client.connect();
    try {
      await holder.query("begin");
      await holder.query("select id from space_items where id = $1 for update", [ids[0]]);
      const running = move(s, alice.id, note, group.id);
      pending.push(running.catch(() => {}));
      expect(await waitForBlockedOrSettled(db.$client, running)).toBe("blocked");
      await holder.query("set local lock_timeout = '2s'");
      await holder.query("select id from space_items where id = $1 for update", [ids[1]]);
      await holder.query("commit");
      expect((await running).statusCode).toBe(200);
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
  });

  it("a link merged into another library's while the move waits for its lock: the reference now points at an item that isn't locked, so the move is refused as busy", async () => {
    const s = await scene(RACE);
    const { db, alice, group, note } = s;
    const third = await seedGroup(db, "Third", [{ userId: alice.id, role: "member" }]);
    const merged = await seedLink(db, { groupId: third.id }, "https://a.example/");
    const kept = await seedLink(db, { ownerId: alice.id }, "https://a.example/");
    await reference(db, note, { item: merged });
    const holder = await db.$client.connect();
    try {
      await holder.query("begin");
      await holder.query("select id from space_items where id = $1 for update", [merged]);
      const running = move(s, alice.id, note, group.id);
      pending.push(running.catch(() => {}));
      expect(await waitForBlockedOrSettled(db.$client, running)).toBe("blocked");
      // What a group transfer does with a link the recipient already has.
      await holder.query("update note_references set target_item_id = $1 where target_item_id = $2", [kept, merged]);
      await holder.query("delete from space_items where id = $1", [merged]);
      await holder.query("commit");
      const res = await running;
      expect([res.statusCode, res.json().error.code]).toEqual([409, "server_busy"]);
      expect(await targetsOf(db, note)).toEqual([kept]);
      expect(await libraryOf(db, { groupId: group.id })).toEqual([]);
    } finally {
      await holder.query("rollback").catch(() => {});
      holder.release();
    }
    expect(copiesOf(await move(s, alice.id, note, group.id)).linkItemIds).toHaveLength(1);
  });

  it("deleting the original from the library while the move runs waits for it, and the copy keeps its bytes", async () => {
    const { state, hook } = interleaver("note-move-locked");
    const s = await scene({ ...RACE, groupTestHook: hook });
    const { db, alice, group, note } = s;
    const file = await seedFile(s, { ownerId: alice.id });
    await reference(db, note, { item: file });
    Object.assign(state, { db, fire: () => db.transaction(tx => deleteSpaceItemInTx(tx, { itemId: file, userId: alice.id })) });
    const res = await move(s, alice.id, note, group.id);
    expect(res.statusCode, res.body).toBe(200);
    expect(state.interleave).toBe("blocked");
    expect(await state.other).toEqual({ kind: "file" });
    const { files } = copiesOf(res);
    expect(await targetsOf(db, note)).toEqual([files[0]!.toItemId]);
    expect(await readFile(uploadFilePath(s.uploadsDir, files[0]!.toItemId), "utf8")).toBe(`bytes of ${file}`);
  });

  for (const action of ["move", "copy"] as const) {
    it(`${action}: an original deleted after the preparation is simply gone, with no reference, row or prepared file left`, async () => {
      const holder: { before?: () => Promise<unknown> } = {};
      const s = await scene({ groupTestHook: async p => { if (p === "note-move-authorized" || p === "note-copy-authorized") await holder.before?.(); } });
      const { db, alice, group, note } = s;
      const file = await seedFile(s, { ownerId: alice.id });
      await reference(db, note, { item: file });
      holder.before = () => db.transaction(tx => deleteSpaceItemInTx(tx, { itemId: file, userId: alice.id }));
      const res = action === "move" ? await move(s, alice.id, note, group.id) : await copy(s, alice.id, note, { groupId: group.id });
      expect(copiesOf(res)).toEqual({ files: [], linkItemIds: [], left: 0 });
      expect(await refsOf(db, res.json().id)).toEqual([]);
      expect(await libraryOf(db, { groupId: group.id })).toEqual([]);
      // Only the original's own name, which the route that deletes an item removes.
      expect(await filesIn(s.uploadsDir)).toEqual([file]);
    });
  }
});
