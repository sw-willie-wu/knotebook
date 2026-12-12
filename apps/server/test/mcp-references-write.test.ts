import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { describe, expect, it } from "vitest";
import { MAX_NOTE_REFERENCES, MAX_SPACE_LINKS, SESSION_COOKIE } from "@knotebook/shared";
import type { Db } from "../src/db/index.js";
import { noteReferenceEvents, noteReferences, spaceItems } from "../src/db/schema.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { REVOKED_MESSAGE } from "../src/mcp/tools/create-transfer-token.js";
import { spaceLockKey } from "../src/storage/space.js";
import { buildCollabTestApp, buildTestApp, freshLimiters } from "./helpers.js";
import { seedTokenForUser } from "./editing-helpers.js";
import { cookieOf, seedGroup, seedNote, seedRole, seedShare, seedUser, setMemberRole } from "./group-helpers.js";
import { mcpPost, rpc } from "./mcp-helpers.js";
import { seedSpaceItem } from "./storage-helpers.js";

const NOTE_NOT_FOUND = "No note with that id. It may not exist, it may not be shared with you, or it may belong to a group you aren't in.";
const WRITE_TOOLS = ["add_note_reference", "add_link_reference", "remove_note_reference"];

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

async function failure(app: FastifyInstance, auth: Auth, name: string, args: Record<string, unknown>): Promise<Record<string, unknown>> {
  const r = await call(app, auth, name, args);
  expect(r.isError, JSON.stringify(r)).toBe(true);
  return r.structuredContent;
}

async function rest(app: FastifyInstance, userId: string, method: "POST" | "DELETE", url: string, payload?: unknown): Promise<LightMyRequestResponse> {
  return app.inject({ method, url, cookies: await cookieOf(userId), ...(payload === undefined ? {} : { payload: payload as Record<string, unknown> }) });
}

const restError = (res: LightMyRequestResponse) => res.json().error as { code: string; message: string };
const session = async (userId: string): Promise<Auth> => ({ cookie: (await cookieOf(userId))[SESSION_COOKIE]! });
const writer = async (db: Db, userId: string): Promise<Auth> => ({ token: (await seedTokenForUser(db, userId, "notes:read notes:write")).token });
const refsOf = (db: Db, noteId: string) => db.select().from(noteReferences).where(eq(noteReferences.noteId, noteId));
const eventsOf = (db: Db, noteId: string) => db.select().from(noteReferenceEvents).where(eq(noteReferenceEvents.noteId, noteId));

async function fillReferences(db: Db, noteId: string, ownerId: string, n: number): Promise<void> {
  const links = await db
    .insert(spaceItems)
    .values(Array.from({ length: n }, (_, i) => ({ ownerId, kind: "link", url: `https://filler.example/${randomUUID()}/${i}` })))
    .returning({ id: spaceItems.id });
  await db.insert(noteReferences).values(links.map(l => ({ noteId, targetItemId: l.id, addedBy: ownerId })));
}

describe("add_note_reference", () => {
  it("adds a note and a library file; a repeat answers alreadyReferenced with the same id and adds nothing", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const host = await seedNote(db, { ownerId: alice.id });
    const other = await seedNote(db, { ownerId: alice.id }, { title: "Other" });
    const file = await seedSpaceItem(db, { kind: "user", id: alice.id }, { size: 5 });
    const link = await seedSpaceItem(db, { kind: "user", id: alice.id }, { url: "https://example.com/a" });
    const auth = await writer(db, alice.id);

    const note = await ok<{ referenceId: string }>(app, auth, "add_note_reference", { note_id: host.id, target_note_id: other.id.toUpperCase() });
    expect(note).toEqual({ referenceId: expect.any(String), kind: "note", alreadyReferenced: false });
    const fileRef = await ok<{ referenceId: string }>(app, auth, "add_note_reference", { note_id: host.id, space_item_id: file });
    expect(fileRef).toEqual({ referenceId: expect.any(String), kind: "file", alreadyReferenced: false });
    expect(await ok(app, auth, "add_note_reference", { note_id: host.id, space_item_id: file })).toEqual({ ...fileRef, alreadyReferenced: true });
    expect((await ok(app, auth, "add_note_reference", { note_id: host.id, space_item_id: link })).kind).toBe("link");
    expect(await ok(app, auth, "add_note_reference", { note_id: host.id, target_note_id: other.id })).toEqual({
      referenceId: note.referenceId, kind: "note", alreadyReferenced: true,
    });
    expect(await refsOf(db, host.id)).toHaveLength(3);
    expect(await eventsOf(db, host.id)).toHaveLength(3);

    const listed = await ok<{ references: Array<{ referenceId: string; noteId?: string }> }>(app, auth, "list_note_references", { note_id: host.id });
    expect(listed.references.find(r => r.noteId === other.id)?.referenceId).toBe(note.referenceId);
  });

  it("needs exactly one of target_note_id and space_item_id; otherwise invalid_body and nothing is written", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const host = await seedNote(db, { ownerId: alice.id });
    const other = await seedNote(db, { ownerId: alice.id });
    const file = await seedSpaceItem(db, { kind: "user", id: alice.id }, { size: 5 });
    const auth = await writer(db, alice.id);
    const invalid = { code: "invalid_body", message: "Pass exactly one of `target_note_id` and `space_item_id`." };
    expect(await failure(app, auth, "add_note_reference", { note_id: host.id })).toEqual(invalid);
    expect(await failure(app, auth, "add_note_reference", { note_id: host.id, target_note_id: other.id, space_item_id: file })).toEqual(invalid);
    expect(await refsOf(db, host.id)).toEqual([]);

    // The role is checked first, as in REST: a note alice can only read refuses even a malformed call.
    const bob = await seedUser(db);
    const bobNote = await seedNote(db, { ownerId: bob.id });
    await seedShare(db, bobNote.id, alice.id, "viewer");
    expect(await failure(app, auth, "add_note_reference", { note_id: bobNote.id, target_note_id: other.id, space_item_id: file })).toEqual({
      code: "forbidden", message: "You don't have edit access to this note.",
    });
  });

  it("refusals carry REST's codes and messages: other-space, unreadable, missing and self targets, a viewer, the reference limit", async () => {
    const { app, db } = await buildTestApp();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const host = await seedNote(db, { ownerId: alice.id });
    const bobNote = await seedNote(db, { ownerId: bob.id });
    const bobFile = await seedSpaceItem(db, { kind: "user", id: bob.id }, { size: 1 });
    const auth = await writer(db, alice.id);

    const restAdd = (target: object) => rest(app, alice.id, "POST", `/api/notes/${host.id}/references`, { targets: [target] });
    for (const [args, target] of [
      [{ target_note_id: bobNote.id }, { kind: "note", noteId: bobNote.id }],
      [{ target_note_id: randomUUID() }, { kind: "note", noteId: randomUUID() }],
      [{ target_note_id: host.id }, { kind: "note", noteId: host.id }],
      [{ space_item_id: bobFile }, { kind: "item", itemId: bobFile }],
      [{ space_item_id: randomUUID() }, { kind: "item", itemId: randomUUID() }],
    ] as const) {
      const viaRest = await restAdd(target);
      expect(viaRest.statusCode).toBe(404);
      expect(await failure(app, auth, "add_note_reference", { note_id: host.id, ...args }), JSON.stringify(args)).toEqual(restError(viaRest));
    }

    await seedShare(db, bobNote.id, alice.id, "viewer");
    const other = await seedNote(db, { ownerId: bob.id });
    const viaRest = await rest(app, alice.id, "POST", `/api/notes/${bobNote.id}/references`, { targets: [{ kind: "note", noteId: other.id }] });
    expect(viaRest.statusCode).toBe(403);
    expect(await failure(app, auth, "add_note_reference", { note_id: bobNote.id, target_note_id: other.id })).toEqual(restError(viaRest));

    const carol = await seedUser(db);
    expect(await failure(app, await writer(db, carol.id), "add_note_reference", { note_id: host.id, target_note_id: randomUUID() })).toEqual({
      code: "not_found", message: NOTE_NOT_FOUND,
    });

    const target = await seedNote(db, { ownerId: alice.id });
    await fillReferences(db, host.id, alice.id, MAX_NOTE_REFERENCES);
    const full = await restAdd({ kind: "note", noteId: target.id });
    expect(full.statusCode).toBe(409);
    expect(await failure(app, auth, "add_note_reference", { note_id: host.id, target_note_id: target.id })).toEqual(restError(full));
    expect(restError(full).code).toBe("reference_limit_reached");
    expect(await refsOf(db, host.id)).toHaveLength(MAX_NOTE_REFERENCES);
  });
});

describe("add_link_reference", () => {
  it("creates the link, reuses it with its title kept, and answers a repeat with alreadyReferenced and no new event", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const host = await seedNote(db, { ownerId: alice.id });
    const second = await seedNote(db, { ownerId: alice.id });
    const auth = await writer(db, alice.id);

    const created = await ok<{ referenceId: string; itemId: string }>(app, auth, "add_link_reference", { note_id: host.id, url: "  HTTPS://Example.COM:443/x  ", title: " Spec " });
    expect(created).toEqual({ referenceId: expect.any(String), itemId: expect.any(String), url: "https://example.com/x", created: true, alreadyReferenced: false });
    expect(await ok(app, auth, "add_link_reference", { note_id: host.id, url: "https://example.com/x", title: "Other" })).toEqual({
      ...created, url: "https://example.com/x", created: false, alreadyReferenced: true,
    });
    const reused = await ok<{ itemId: string; created: boolean; alreadyReferenced: boolean }>(app, auth, "add_link_reference", {
      note_id: second.id, url: "https://example.com/x", title: "Ignored",
    });
    expect(reused).toMatchObject({ itemId: created.itemId, created: false, alreadyReferenced: false });
    const [item] = await db.select().from(spaceItems).where(eq(spaceItems.id, created.itemId));
    expect(item!.title).toBe("Spec");
    expect(await eventsOf(db, host.id)).toHaveLength(1);
  });

  it("bad addresses and titles, the two limits and a busy space lock carry REST's codes and messages", async () => {
    const { app, db } = await buildTestApp({ storageLockTimeoutMs: 100 });
    const alice = await seedUser(db);
    const host = await seedNote(db, { ownerId: alice.id });
    const auth = await writer(db, alice.id);
    const restLink = (payload: object, noteId = host.id) => rest(app, alice.id, "POST", `/api/notes/${noteId}/references/links`, payload);
    const same = async (payload: { url: string; title?: string }, noteId = host.id) => {
      const viaRest = await restLink(payload, noteId);
      expect(viaRest.statusCode, JSON.stringify(payload)).toBeGreaterThanOrEqual(400);
      expect(await failure(app, auth, "add_link_reference", { note_id: noteId, ...payload }), JSON.stringify(payload)).toEqual(restError(viaRest));
      return restError(viaRest).code;
    };

    expect(await same({ url: "javascript:alert(1)" })).toBe("invalid_url");
    expect(await same({ url: "https://user:pass@example.com/" })).toBe("invalid_url");
    expect(await same({ url: "not a url" })).toBe("invalid_url");
    expect(await same({ url: `https://example.com/${"a".repeat(2000)}` })).toBe("invalid_url");
    expect(await same({ url: "https://example.com/t", title: "t".repeat(201) })).toBe("invalid_title");

    const holder = await db.$client.connect();
    try {
      await holder.query("begin");
      await holder.query("select pg_advisory_xact_lock(hashtextextended($1::text, 0))", [spaceLockKey({ kind: "user", id: alice.id })]);
      expect(await same({ url: "https://busy.example/" })).toBe("server_busy");
    } finally {
      await holder.query("rollback");
      holder.release();
    }

    const full = await seedNote(db, { ownerId: alice.id });
    await fillReferences(db, full.id, alice.id, MAX_NOTE_REFERENCES);
    expect(await same({ url: "https://new.example/" }, full.id)).toBe("reference_limit_reached");

    const bob = await seedUser(db);
    const bobNote = await seedNote(db, { ownerId: bob.id });
    await seedShare(db, bobNote.id, alice.id, "editor");
    await db.insert(spaceItems).values(Array.from({ length: MAX_SPACE_LINKS }, (_, i) => ({ ownerId: bob.id, kind: "link", url: `https://bulk.example/${i}` })));
    expect(await same({ url: "https://one-more.example/" }, bobNote.id)).toBe("link_limit_reached");
    // An address the full library already has is reused, so the link limit doesn't apply.
    expect((await ok(app, auth, "add_link_reference", { note_id: bobNote.id, url: "https://bulk.example/7" })).created).toBe(false);
  });
});

describe("remove_note_reference", () => {
  it("removes only the reference and keeps the note and the library item; an unknown or already removed id answers like REST", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const host = await seedNote(db, { ownerId: alice.id });
    const auth = await writer(db, alice.id);
    const { referenceId, itemId } = await ok<{ referenceId: string; itemId: string }>(app, auth, "add_link_reference", { note_id: host.id, url: "https://example.com/" });

    expect(await ok(app, auth, "remove_note_reference", { note_id: host.id, reference_id: referenceId.toUpperCase() })).toEqual({ removed: true });
    expect(await refsOf(db, host.id)).toEqual([]);
    expect(await db.select().from(spaceItems).where(eq(spaceItems.id, itemId))).toHaveLength(1);

    for (const id of [referenceId, randomUUID()]) {
      const viaRest = await rest(app, alice.id, "DELETE", `/api/notes/${host.id}/references/${id}`);
      expect(viaRest.statusCode).toBe(404);
      expect(await failure(app, auth, "remove_note_reference", { note_id: host.id, reference_id: id })).toEqual(restError(viaRest));
    }
  });
});

describe("reference writes: access, limits and records", () => {
  it("a share editor can add links and remove any reference, but add_note_reference with a library item is not_found", async () => {
    const { app, db } = await buildTestApp();
    const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const host = await seedNote(db, { ownerId: alice.id });
    const secret = await seedNote(db, { ownerId: alice.id });
    await seedShare(db, host.id, bob.id, "editor");
    const file = await seedSpaceItem(db, { kind: "user", id: alice.id }, { size: 3 });
    const [fileRef] = await db.insert(noteReferences).values({ noteId: host.id, targetItemId: file, addedBy: alice.id }).returning({ id: noteReferences.id });
    const [secretRef] = await db.insert(noteReferences).values({ noteId: host.id, targetNoteId: secret.id, addedBy: alice.id }).returning({ id: noteReferences.id });
    const bobAuth = await writer(db, bob.id);

    expect((await ok(app, bobAuth, "add_link_reference", { note_id: host.id, url: "https://b.example/" })).created).toBe(true);
    expect(await failure(app, bobAuth, "add_note_reference", { note_id: host.id, space_item_id: file })).toEqual({ code: "not_found", message: "No item with that id." });
    // bob can't read `secret`, and he isn't a library member, so he can't access either reference; he can still remove both.
    const listed = await ok<{ references: Array<{ referenceId: string; accessible: boolean }> }>(app, bobAuth, "list_note_references", { note_id: host.id });
    expect(listed.references.filter(r => r.referenceId === secretRef!.id).map(r => r.accessible)).toEqual([false]);
    for (const r of [fileRef!, secretRef!]) expect(await ok(app, bobAuth, "remove_note_reference", { note_id: host.id, reference_id: r.id })).toEqual({ removed: true });
    expect((await refsOf(db, host.id)).map(r => r.targetItemId === null ? "note" : "item")).toEqual(["item"]);
  });

  it("read-only credential: tools not listed", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const names = async (auth: Auth) => ((await mcpPost(app, rpc("tools/list"), auth)).json().result.tools as Array<{ name: string }>).map(t => t.name);
    const readOnly = await names({ token: (await seedTokenForUser(db, alice.id, "notes:read")).token });
    for (const name of WRITE_TOOLS) expect(readOnly, name).not.toContain(name);
    for (const auth of [await writer(db, alice.id), await session(alice.id)]) {
      const listed = await names(auth);
      for (const name of WRITE_TOOLS) expect(listed, name).toContain(name);
    }
  });

  it("writes count toward tokenWrite and edit limits", async () => {
    const tokenWrite = new FixedWindowLimiter({ limit: 4, windowMs: 600_000 });
    const edit = new FixedWindowLimiter({ limit: 2, windowMs: 600_000 });
    const { app, db } = await buildTestApp({ limiters: freshLimiters({ tokenWrite, edit }) });
    const [alice, carol] = await Promise.all([seedUser(db), seedUser(db)]);
    const host = await seedNote(db, { ownerId: alice.id });
    const other = await seedNote(db, { ownerId: alice.id });
    const auth = await writer(db, alice.id);

    // A note alice can't see and one she can only read: tokenWrite is charged, edit is not.
    const carolNote = await seedNote(db, { ownerId: carol.id });
    expect((await failure(app, auth, "add_link_reference", { note_id: carolNote.id, url: "https://a.example/" })).code).toBe("not_found");
    const readOnlyNote = await seedNote(db, { ownerId: carol.id });
    await seedShare(db, readOnlyNote.id, alice.id, "viewer");
    expect((await failure(app, auth, "add_note_reference", { note_id: readOnlyNote.id, target_note_id: carolNote.id })).code).toBe("forbidden");
    expect((await ok(app, auth, "add_note_reference", { note_id: host.id, target_note_id: other.id })).alreadyReferenced).toBe(false);
    expect((await ok(app, auth, "add_link_reference", { note_id: host.id, url: "https://a.example/" })).created).toBe(true);
    expect(await failure(app, auth, "remove_note_reference", { note_id: host.id, reference_id: randomUUID() })).toEqual({
      code: "too_many_requests", message: "Too many writes with this credential right now. Wait a few minutes before writing again.",
    });

    // A session skips tokenWrite but shares the edit limiter, which the two successful writes above used up.
    expect(await failure(app, await session(alice.id), "remove_note_reference", { note_id: host.id, reference_id: randomUUID() })).toEqual({
      code: "too_many_requests", message: "Too many writes. Wait a moment and try again.",
    });
  });

  it("events carry source mcp, token id and agent label", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const host = await seedNote(db, { ownerId: alice.id });
    const other = await seedNote(db, { ownerId: alice.id });
    const { token, tokenId } = await seedTokenForUser(db, alice.id, "notes:read notes:write", "helper bot");
    const auth = { token };

    const { referenceId } = await ok<{ referenceId: string }>(app, auth, "add_note_reference", { note_id: host.id, target_note_id: other.id });
    const link = await ok<{ referenceId: string; itemId: string }>(app, auth, "add_link_reference", { note_id: host.id, url: "https://example.com/" });
    await ok(app, auth, "remove_note_reference", { note_id: host.id, reference_id: referenceId });
    await ok(app, await session(alice.id), "remove_note_reference", { note_id: host.id, reference_id: link.referenceId });

    const events = (await eventsOf(db, host.id)).sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime());
    const shape = (e: (typeof events)[number]) => ({ action: e.action, source: e.source, tokenId: e.tokenId, agentLabel: e.agentLabel, userId: e.userId, targetKind: e.targetKind, targetId: e.targetId });
    expect(events.map(shape)).toEqual([
      { action: "add", source: "mcp", tokenId, agentLabel: "helper", userId: alice.id, targetKind: "note", targetId: other.id },
      { action: "add_link", source: "mcp", tokenId, agentLabel: "helper", userId: alice.id, targetKind: "link", targetId: link.itemId },
      { action: "remove", source: "mcp", tokenId, agentLabel: "helper", userId: alice.id, targetKind: "note", targetId: other.id },
      { action: "remove", source: "mcp", tokenId: null, agentLabel: null, userId: alice.id, targetKind: "link", targetId: link.itemId },
    ]);
  });
});

type ListedTool = { name: string; description: string; annotations?: unknown; inputSchema: { properties: Record<string, { description?: string }>; required?: string[] } };
async function listedTools(app: FastifyInstance, auth: Auth): Promise<ListedTool[]> {
  return (await mcpPost(app, rpc("tools/list"), auth)).json().result.tools as ListedTool[];
}
const toolOf = async (app: FastifyInstance, auth: Auth, name: string) => (await listedTools(app, auth)).find(t => t.name === name)!;

const ANR_1 = "Add a reference to a note: another note, or a file or link from the library of the note's space.";
const ANR_2 = "It sits beside the note's content, which doesn't change.";
const ANR_3 =
  "Pass exactly one of `target_note_id` (another note in the same space that you can read) and `space_item_id` (an `itemId` from " +
  "list_space_items; only the space's library members can add these).";
const ANR_4 = "A target that doesn't meet these conditions answers not_found.";
const ANR_5 = "Needs edit access to the note.";
const ANR_6 = "If the note already references it, nothing is added or recorded and `alreadyReferenced` is true.";
const ANR_7 = "For a web link, use add_link_reference.";
const UNDO_IN_APP = "can usually undo it from the note's AI edit history in the app, but no tool here reverts it.";
const ANR_8 = `Adding it is recorded in the note's history: a person who can edit the note ${UNDO_IN_APP}`;
const ANR_UPLOAD_TOKEN_1 =
  "To add a file that isn't in the library, or if you aren't a library member, upload it: create_transfer_token with purpose " +
  "`space_file_upload` gives a curl command that stores the file in the library and adds the reference.";
const ANR_UPLOAD_TOKEN_2 = "Without a shell to run it, ask the user to upload the file in the note's References panel.";
const ANR_UPLOAD_SESSION =
  "No tool on this connection uploads a file: to add a file that isn't in the library, or if you aren't a library member, ask the " +
  "user to upload it in the note's References panel.";
const ANR_HEAD = [ANR_1, ANR_2, ANR_3, ANR_4, ANR_5, ANR_6, ANR_8, ANR_7];

const ALR_1 = "Add a web link to a note's references, beside its content, which doesn't change.";
const ALR_2 =
  "The link goes into the library of the note's space; if the library already has that address, that link is reused and keeps its title (`created` is false).";
const ALR_3 = "If the note already references it, nothing is added or recorded and `alreadyReferenced` is true.";
const ALR_3B =
  `Adding it to the note is recorded in the note's history: a person who can edit the note ${UNDO_IN_APP} ` +
  "Undoing it takes it off this note but leaves it in the library.";
const ALR_4 = "Only the address and title are stored; the server never fetches the page.";
const ALR_5 = "Needs edit access to the note, not library membership.";
const ALR_6 = "No tool here deletes a library item or changes a link's title; people do that on the space's library page.";

const RNR_1 = "Remove one reference from a note.";
const RNR_2 = "This only takes the reference off this note: the note, file or link it points to is not deleted, and the note's content doesn't change.";
const RNR_3 = "Any reference on the note can be removed, including one you can't access.";
const RNR_4 = "Needs edit access to the note.";
const RNR_4B =
  "The removal is recorded in the note's history: a person who can edit the note and could add that reference themselves (for a " +
  `file or link, a library member) ${UNDO_IN_APP}`;
const RNR_5 = "A `reference_id` that isn't on this note answers not_found.";

describe("credential revoked during a reference write", () => {
  it("answers like create_transfer_token does, not server_busy, and writes nothing", async () => {
    let revoke: (() => Promise<void>) | null = null;
    const { app, db } = await buildTestApp({
      groupTestHook: async point => {
        if (point !== "storage-space-locked" || revoke === null) return;
        const run = revoke;
        revoke = null;
        await run();
      },
    });
    const alice = await seedUser(db);
    const host = await seedNote(db, { ownerId: alice.id });
    const { token, tokenId } = await seedTokenForUser(db, alice.id, "notes:read notes:write");
    revoke = async () => {
      const res = await app.inject({ method: "DELETE", url: `/api/auth/tokens/${tokenId}`, cookies: await cookieOf(alice.id) });
      expect(res.statusCode).toBeLessThan(300);
    };

    expect(await failure(app, { token }, "add_link_reference", { note_id: host.id, url: "https://revoked.example/" })).toEqual({ code: "unauthorized", message: REVOKED_MESSAGE });
    expect(revoke).toBeNull();
    expect(await refsOf(db, host.id)).toEqual([]);
    expect(await eventsOf(db, host.id)).toEqual([]);
    expect(await db.select().from(spaceItems).where(eq(spaceItems.ownerId, alice.id))).toEqual([]);
  });
});

describe("descriptions", () => {
  it("add_note_reference: the token description points at space_file_upload; the session one mentions neither create_transfer_token nor tokens", async () => {
    const { app, db } = await buildCollabTestApp();
    const alice = await seedUser(db);
    const token = (await toolOf(app, await writer(db, alice.id), "add_note_reference")).description;
    const sessionText = (await toolOf(app, await session(alice.id), "add_note_reference")).description;
    expect(token).toBe([...ANR_HEAD, ANR_UPLOAD_TOKEN_1, ANR_UPLOAD_TOKEN_2].join(" "));
    expect(sessionText).toBe([...ANR_HEAD, ANR_UPLOAD_SESSION].join(" "));
    expect(sessionText).not.toContain("create_transfer_token");
    expect(sessionText).not.toMatch(/token|curl|shell/i);
  });

  // One assertion per sentence, so dropping or rewording any single one goes red on its own line.
  for (const [tool, sentences] of [
    ["add_note_reference", [...ANR_HEAD, ANR_UPLOAD_TOKEN_1, ANR_UPLOAD_TOKEN_2]],
    ["add_link_reference", [ALR_1, ALR_2, ALR_3, ALR_3B, ALR_4, ALR_5, ALR_6]],
    ["remove_note_reference", [RNR_1, RNR_2, RNR_3, RNR_4B, RNR_4, RNR_5]],
  ] as const) {
    for (const sentence of sentences) {
      it(`${tool} token description: ${sentence.slice(0, 60)}`, async () => {
        const { app, db } = await buildCollabTestApp();
        const alice = await seedUser(db);
        expect((await toolOf(app, await writer(db, alice.id), tool)).description).toContain(sentence);
      });
    }
  }

  it("add_link_reference and remove_note_reference: one description for tokens and sessions, never naming a token, verbatim", async () => {
    const { app, db } = await buildCollabTestApp();
    const alice = await seedUser(db);
    const tokenAuth = await writer(db, alice.id);
    const sessionAuth = await session(alice.id);
    for (const [tool, sentences] of [["add_link_reference", [ALR_1, ALR_2, ALR_3, ALR_3B, ALR_4, ALR_5, ALR_6]], ["remove_note_reference", [RNR_1, RNR_2, RNR_3, RNR_4B, RNR_4, RNR_5]]] as const) {
      const text = (await toolOf(app, tokenAuth, tool)).description;
      expect(text).toBe(sentences.join(" "));
      expect((await toolOf(app, sessionAuth, tool)).description).toBe(text);
      expect(text).not.toMatch(/token/i);
    }
  });

  // Without collab the edits list and the revert route aren't registered, so nothing here may promise a recorded, undoable change.
  it("without collaboration the three descriptions leave out the history sentence", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const tokenAuth = await writer(db, alice.id);
    expect((await toolOf(app, tokenAuth, "add_note_reference")).description).toBe(
      [ANR_1, ANR_2, ANR_3, ANR_4, ANR_5, ANR_6, ANR_7, ANR_UPLOAD_TOKEN_1, ANR_UPLOAD_TOKEN_2].join(" ")
    );
    expect((await toolOf(app, await session(alice.id), "add_note_reference")).description).toBe(
      [ANR_1, ANR_2, ANR_3, ANR_4, ANR_5, ANR_6, ANR_7, ANR_UPLOAD_SESSION].join(" ")
    );
    expect((await toolOf(app, tokenAuth, "add_link_reference")).description).toBe([ALR_1, ALR_2, ALR_3, ALR_4, ALR_5, ALR_6].join(" "));
    expect((await toolOf(app, tokenAuth, "remove_note_reference")).description).toBe([RNR_1, RNR_2, RNR_3, RNR_4, RNR_5].join(" "));
    for (const tool of ["add_note_reference", "add_link_reference", "remove_note_reference"]) {
      expect((await toolOf(app, tokenAuth, tool)).description).not.toMatch(/history|undo/);
    }
  });

  it("field descriptions and required fields", async () => {
    const { app, db } = await buildTestApp();
    const alice = await seedUser(db);
    const auth = await writer(db, alice.id);
    const anr = await toolOf(app, auth, "add_note_reference");
    expect(anr.inputSchema.properties.target_note_id!.description).toBe("The id of the note to reference. Give this or `space_item_id`, not both.");
    expect(anr.inputSchema.properties.space_item_id!.description).toBe("The `itemId` of the library file or link to reference. Give this or `target_note_id`, not both.");
    expect(anr.inputSchema.required).toEqual(["note_id"]);
    const alr = await toolOf(app, auth, "add_link_reference");
    expect(alr.inputSchema.properties.url!.description).toBe("An http or https address, at most 2,000 characters.");
    expect(alr.inputSchema.properties.title!.description).toBe("A title, at most 200 characters; used only when the link is new to the library.");
    expect(alr.inputSchema.required).toEqual(["note_id", "url"]);
    const rnr = await toolOf(app, auth, "remove_note_reference");
    expect(rnr.inputSchema.properties.reference_id!.description).toBe("The reference's `referenceId`, from list_note_references.");
    expect(rnr.inputSchema.required).toEqual(["note_id", "reference_id"]);
  });
});

describe("list_space_items for a reader who isn't a library member", () => {
  const FIRST = "You aren't a member of this note's space library, so you can't list it.";

  async function scene() {
    const ctx = await buildTestApp();
    const [alice, bob] = await Promise.all([seedUser(ctx.db), seedUser(ctx.db)]);
    const g = await seedGroup(ctx.db, "G", [{ userId: alice.id, role: "member" }, { userId: bob.id, role: "member" }]);
    await setMemberRole(ctx.db, g.id, bob.id, await seedRole(ctx.db, g.id, "reader", { canRead: true }));
    const note = await seedNote(ctx.db, { groupId: g.id });
    return { ...ctx, bob, note };
  }

  it("a token that can write is told it can still add links and upload files", async () => {
    const { app, db, bob, note } = await scene();
    expect(await failure(app, await writer(db, bob.id), "list_space_items", { note_id: note.id, kind: "file" })).toEqual({
      code: "forbidden", message: `${FIRST} You can still add links to this note, and upload a file to it (that adds a new copy to the library), if you can edit it.`,
    });
  });

  it("a session is told it can still add links, with no mention of uploading", async () => {
    const { app, bob, note } = await scene();
    const out = await failure(app, await session(bob.id), "list_space_items", { note_id: note.id, kind: "link" });
    expect(out).toEqual({ code: "forbidden", message: `${FIRST} You can still add links to this note if you can edit it.` });
    expect(out.message).not.toContain("upload");
  });

  it("a read-only token gets only the first sentence", async () => {
    const { app, db, bob, note } = await scene();
    expect(await failure(app, { token: (await seedTokenForUser(db, bob.id, "notes:read")).token }, "list_space_items", { note_id: note.id, kind: "file" })).toEqual({
      code: "forbidden", message: FIRST,
    });
  });
});
