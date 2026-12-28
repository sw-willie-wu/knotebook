import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { SESSION_COOKIE, type FileTextStateDto, type NoteFileTextStatesDto, type NoteReferenceDto, type NoteReferencesDto, type SpaceItemDto, type SpaceItemsPageDto } from "@knotebook/shared";
import { noteReferences, spaceItems } from "../src/db/schema.js";
import type { ExtractorHealth } from "../src/extraction/contract.js";
import { chatApp } from "./ai-chat-helpers.js";
import { imageDoc, seedDoc, seedUpload } from "./copy-helpers.js";
import { seedTokenForUser } from "./editing-helpers.js";
import {
  extractionScene, insertLibraryFile, insertUpload, PDF, seedExtraction, seedItemExtraction, type ExtractionSceneOptions, type SeedRow,
} from "./extraction-helpers.js";
import { cookieOf, seedGroup, seedNote, seedRole, seedShare, seedUser, setMemberRole } from "./group-helpers.js";
import { loadExample } from "./helpers/fake-extractor.js";
import { mcpPost, rpc } from "./mcp-helpers.js";

const MIB = 1_048_576;
const DONE: SeedRow = { status: "done", segments: [{ number: 1, source: "text_layer", text: "secret plans" }] };
const ENCRYPTED: SeedRow = { status: "failed", errorCode: "encrypted" };
const PENDING_STATE: FileTextStateDto = { state: "pending" };
const DONE_STATE: FileTextStateDto = { state: "done" };
const ENCRYPTED_STATE: FileTextStateDto = { state: "failed", reason: "encrypted" };
const NOT_FOUND = { error: { code: "not_found", message: "No note with that id." } };

async function scene(opts: ExtractionSceneOptions & { connect?: boolean } = {}) {
  const { connect = true, ...rest } = opts;
  const s = await extractionScene({ health: loadExample("health.ocr") as ExtractorHealth, ...rest });
  if (connect) await s.app.extraction.health()?.checkNow();
  const admin = await seedUser(s.db, { isAdmin: true });
  const get = async (userId: string, url: string) => s.app.inject({ method: "GET", url, cookies: await cookieOf(userId) });
  const statesUrl = (noteId: string, ids: readonly string[]) => `/api/notes/${noteId}/file-text-states?ids=${ids.join(",")}`;
  const states = async (ids: readonly string[], o: { userId?: string; noteId?: string } = {}) => {
    const res = await get(o.userId ?? s.alice.id, statesUrl(o.noteId ?? s.note.id, ids));
    expect(res.statusCode, res.body).toBe(200);
    return new Map((res.json() as NoteFileTextStatesDto).files.map(f => [f.uploadId, f.textState]));
  };
  const attachment = async (row: SeedRow | null, o: { noteId?: string; mime?: string; size?: number } = {}) => {
    const id = await insertUpload(s.db, o.noteId ?? s.note.id, s.alice.id, o);
    if (row !== null) await seedExtraction(s.db, id, row);
    return id;
  };
  const libraryFile = async (row: SeedRow | null, o: { space?: { ownerId: string } | { groupId: string }; mime?: string; size?: number } = {}) => {
    const id = await insertLibraryFile(s.db, o.space ?? { ownerId: s.alice.id }, o);
    if (row !== null) await seedItemExtraction(s.db, id, row);
    return id;
  };
  const refer = (noteId: string, itemId: string) => s.db.insert(noteReferences).values({ noteId, targetItemId: itemId, addedBy: s.alice.id });
  const referencesOf = async (userId: string) => {
    const res = await get(userId, `/api/notes/${s.note.id}/references`);
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as NoteReferencesDto).references;
  };
  const libraryOf = async (base = "/api/spaces/me/items", kind = "file") => {
    const res = await get(s.alice.id, `${base}?kind=${kind}`);
    expect(res.statusCode, res.body).toBe(200);
    return (res.json() as SpaceItemsPageDto).items;
  };
  const setLimits = async (set: Record<string, number | null>) => {
    const res = await s.app.inject({ method: "PATCH", url: "/api/admin/limits", cookies: await cookieOf(admin.id), payload: { set } });
    expect(res.statusCode, res.body).toBe(200);
  };
  return { ...s, admin, get, statesUrl, states, attachment, libraryFile, refer, referencesOf, libraryOf, setLimits };
}

/** By item id, for the files the caller can open; undefined when the entry has no state. */
function stateByItem(entries: ReadonlyArray<NoteReferenceDto | SpaceItemDto>): Record<string, FileTextStateDto | undefined> {
  const out: Record<string, FileTextStateDto | undefined> = {};
  for (const e of entries) {
    if (e.kind !== "file") continue;
    if (!("accessible" in e)) out[e.id] = e.textState;
    else if (e.accessible) out[e.itemId] = e.textState;
  }
  return out;
}

describe("GET /api/notes/:id/file-text-states: access", () => {
  it("the owner, a viewer and a group reader get the states, without the text itself", async () => {
    const s = await scene();
    const viewer = await seedUser(s.db);
    await seedShare(s.db, s.note.id, viewer.id, "viewer");
    const done = await s.attachment(DONE);
    for (const userId of [s.alice.id, viewer.id]) expect(await s.states([done], { userId })).toEqual(new Map([[done, DONE_STATE]]));

    const reader = await seedUser(s.db);
    const g = await seedGroup(s.db, "G", [{ userId: s.alice.id, role: "admin" }, { userId: reader.id, role: "member" }]);
    await setMemberRole(s.db, g.id, reader.id, await seedRole(s.db, g.id, "reader", { canRead: true }));
    const groupNote = await seedNote(s.db, { groupId: g.id });
    const inGroup = await s.attachment(DONE, { noteId: groupNote.id });
    const res = await s.get(reader.id, s.statesUrl(groupNote.id, [inGroup]));
    expect(res.statusCode).toBe(200);
    expect(res.json()).toEqual({ files: [{ uploadId: inGroup, textState: DONE_STATE }] });
    expect(res.body).not.toContain("secret plans");
  });

  it("a stranger, a note in the trash and a malformed note id are the same 404, whatever `ids` holds", async () => {
    const s = await scene();
    const stranger = await seedUser(s.db);
    const id = await s.attachment(DONE);
    const trashed = await seedNote(s.db, { ownerId: s.alice.id });
    const inTrash = await s.attachment(DONE, { noteId: trashed.id });
    await s.pool.query(`update notes set deleted_at = now() where id = $1`, [trashed.id]);
    const cases: Array<[userId: string, noteId: string, uploadId: string]> = [
      [stranger.id, s.note.id, id],
      [s.admin.id, s.note.id, id],
      [s.alice.id, trashed.id, inTrash],
      [s.alice.id, randomUUID(), id],
      [s.alice.id, "not-a-uuid", id],
    ];
    for (const [userId, noteId, uploadId] of cases) {
      for (const query of [`?ids=${uploadId}`, "?ids=nope", "?ids=", ""]) {
        const res = await s.get(userId, `/api/notes/${noteId}/file-text-states${query}`);
        expect(res.statusCode, `${noteId}${query}`).toBe(404);
        expect(res.json()).toEqual(NOT_FOUND);
      }
    }
  });

  it("an API token isn't accepted", async () => {
    const s = await scene();
    const id = await s.attachment(DONE);
    const { token } = await seedTokenForUser(s.db, s.alice.id, "notes:read");
    const res = await s.app.inject({ method: "GET", url: s.statesUrl(s.note.id, [id]), headers: { authorization: `Bearer ${token}` } });
    expect(res.statusCode).toBe(401);
  });

  it("only answered requests count against the read limit, which comes after the 404 and the 400", async () => {
    const s = await scene();
    const id = await s.attachment(DONE);
    await s.setLimits({ rateContentRead: 12 });
    const missing = `/api/notes/${randomUUID()}/file-text-states?ids=${id}`;
    const malformed = `/api/notes/${s.note.id}/file-text-states?ids=nope`;
    for (let i = 0; i < 13; i++) {
      expect((await s.get(s.alice.id, missing)).statusCode).toBe(404);
      expect((await s.get(s.alice.id, malformed)).statusCode).toBe(400);
    }
    for (let i = 0; i < 12; i++) expect((await s.get(s.alice.id, s.statesUrl(s.note.id, [id]))).statusCode).toBe(200);
    const refused = await s.get(s.alice.id, s.statesUrl(s.note.id, [id]));
    expect(refused.statusCode).toBe(429);
    expect(refused.json().error.code).toBe("too_many_requests");
    expect((await s.get(s.alice.id, missing)).statusCode).toBe(404);
    expect((await s.get(s.alice.id, malformed)).statusCode).toBe(400);
  });
});

describe("GET /api/notes/:id/file-text-states: ids", () => {
  it("answers for every upload asked for, and never names one that wasn't", async () => {
    const s = await scene();
    const a = await s.attachment(DONE);
    const b = await s.attachment(ENCRYPTED);
    const unasked = await s.attachment(DONE);
    const res = await s.get(s.alice.id, s.statesUrl(s.note.id, [a, b]));
    expect((res.json() as NoteFileTextStatesDto).files).toHaveLength(2);
    expect(res.body).not.toContain(unasked);
    expect(await s.states([a, b])).toEqual(new Map<string, FileTextStateDto>([[a, DONE_STATE], [b, ENCRYPTED_STATE]]));
  });

  it("upper case and repeats give one entry", async () => {
    const s = await scene();
    const id = await s.attachment(DONE);
    const files = [{ uploadId: id, textState: DONE_STATE }];
    const repeated = Array.from({ length: 101 }, (_, i) => (i % 2 === 0 ? id : id.toUpperCase()));
    const others = Array.from({ length: 99 }, () => randomUUID());
    for (const ids of [[id.toUpperCase()], [id.toUpperCase(), id, id], repeated, [...others, id, id.toUpperCase()]]) {
      const res = await s.get(s.alice.id, s.statesUrl(s.note.id.toUpperCase(), ids));
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ files });
    }
  });

  it("100 ids are read; none, 101, a malformed one or another parameter are 400", async () => {
    const s = await scene();
    const id = await s.attachment(DONE);
    const others = Array.from({ length: 100 }, () => randomUUID());
    expect(await s.states([...others.slice(1), id])).toEqual(new Map([[id, DONE_STATE]]));
    for (const query of [
      "", "?ids=", `?ids=${[...others, id].join(",")}`, "?ids=nope", `?ids=${id},nope`, `?ids=${id},`, `?ids=,${id}`, `?ids=${id},%20${id}`,
      `?ids=${id}&limit=5`, `?ids=${id}&ids=${id}`, `?ids%5B%5D=${id}`, "?limit=5",
    ]) {
      const res = await s.get(s.alice.id, `/api/notes/${s.note.id}/file-text-states${query}`);
      expect(res.statusCode, query).toBe(400);
      expect(res.json()).toEqual({ error: { code: "invalid_body", message: "Invalid query parameters." } });
    }
  });

  it("an id that isn't an upload of this note, or one of a type that isn't read, answers exactly like an id that doesn't exist", async () => {
    const s = await scene();
    const stranger = await seedUser(s.db);
    const readable = await seedNote(s.db, { ownerId: s.alice.id });
    const hidden = await seedNote(s.db, { ownerId: stranger.id });
    const valid = await s.attachment(ENCRYPTED);
    const item = await s.libraryFile(DONE);
    await s.refer(s.note.id, item);
    const ids: Record<string, string> = {
      "upload of another note the caller can read": await s.attachment(DONE, { noteId: readable.id }),
      "upload of a note the caller can't read": await s.attachment(DONE, { noteId: hidden.id }),
      "waiting upload of a note the caller can't read": await s.attachment(null, { noteId: hidden.id }),
      "library file": item,
      "image of this note": await s.attachment(null, { mime: "image/png" }),
      "unsupported file of this note": await s.attachment({ status: "unsupported", errorCode: "unsupported_type" }),
      "the note itself": s.note.id,
    };
    const answer = async (asked: readonly string[]) => {
      const res = await s.get(s.alice.id, s.statesUrl(s.note.id, asked));
      return { status: res.statusCode, body: res.body, headers: { ...res.headers, date: undefined } };
    };
    const missing = await answer([randomUUID()]);
    expect(missing).toMatchObject({ status: 200, body: '{"files":[]}' });
    const alone = await answer([valid]);
    expect(JSON.parse(alone.body)).toEqual({ files: [{ uploadId: valid, textState: ENCRYPTED_STATE }] });
    for (const [name, id] of Object.entries(ids)) {
      expect(await answer([id]), name).toEqual(missing);
      expect(await answer([valid, id]), name).toEqual(alone);
      expect(await answer([id, valid]), name).toEqual(alone);
    }
    expect(await answer([...Object.values(ids), valid])).toEqual(alone);
  });
});

describe("file text states: what they say", () => {
  it("counts stored pages and the ones without text, not `pages_without_text`", async () => {
    const s = await scene();
    const row: SeedRow = {
      status: "partial", pageCount: 4, pagesWithoutText: 3,
      segments: [{ number: 1, source: "text_layer" }, { number: 2, source: "ocr" }, { number: 3, source: "ocr" }, { number: 4, source: "none" }],
    };
    const state: FileTextStateDto = { state: "partial", reason: "unrecognized", readPages: 4, pageCount: 4, unrecognizedPages: 1 };
    const id = await s.attachment(row);
    const capped = await s.attachment({ ...row, pageCount: 40, truncatedReason: "max_pages" });
    const cut = await s.attachment({ status: "partial", segments: [{ number: 1, source: "text_layer" }], pageCount: 1 });
    expect(await s.states([id, capped, cut])).toEqual(new Map<string, FileTextStateDto>([
      [id, state],
      [capped, { ...state, reason: "pages", pageCount: 40 }],
      [cut, { state: "partial", reason: "length", readPages: 1, pageCount: 1, unrecognizedPages: 0 }],
    ]));
    const item = await s.libraryFile(row);
    expect(stateByItem(await s.libraryOf())).toEqual({ [item]: state });
  });

  it("a waiting file is pending, also once the extractor went away; before the first connection only stored rows show", async () => {
    const s = await scene({ connect: false });
    const noRow = await s.attachment(null);
    const pending = await s.attachment({ status: "pending" });
    const done = await s.attachment(DONE);
    expect(await s.states([noRow, pending, done])).toEqual(new Map<string, FileTextStateDto>([[pending, PENDING_STATE], [done, DONE_STATE]]));
    await s.app.extraction.health()!.checkNow();
    const all = new Map<string, FileTextStateDto>([[noRow, PENDING_STATE], [pending, PENDING_STATE], [done, DONE_STATE]]);
    expect(await s.states([noRow, pending, done])).toEqual(all);
    await s.fake.close();
    expect((await s.app.extraction.health()!.checkNow()).status).toBe("unreachable");
    expect(await s.states([noRow, pending, done])).toEqual(all);
  });

  it("a file settled by another extractor version is pending again", async () => {
    const s = await scene();
    const id = await s.attachment({ ...DONE, extractorVersion: 2 });
    expect(await s.states([id])).toEqual(new Map([[id, PENDING_STATE]]));
  });

  it("the size limit in the answer follows the site limit", async () => {
    const s = await scene();
    const row: SeedRow = { status: "failed", errorCode: "too_large" };
    const id = await s.attachment(row, { size: 3 * MIB });
    const item = await s.libraryFile(row, { size: 3 * MIB });
    await s.refer(s.note.id, item);
    const answers = async () => [(await s.states([id])).get(id), stateByItem(await s.referencesOf(s.alice.id))[item], stateByItem(await s.libraryOf())[item]];
    const everywhere = (state: FileTextStateDto) => [state, state, state];
    expect(await answers()).toEqual(everywhere({ state: "failed", reason: "too_large_before" }));
    await s.setLimits({ extractFileMaxMib: 2 });
    expect(await answers()).toEqual(everywhere({ state: "failed", reason: "too_large", limitBytes: 2 * MIB }));
    await s.setLimits({ extractFileMaxMib: 3 });
    expect(await answers()).toEqual(everywhere({ state: "failed", reason: "too_large_before" }));
  });

  it("the size limit in the answer is the smaller of the site's and the extractor's; the extractor's counts once it has answered, also after it went away", async () => {
    const s = await scene({ connect: false });
    s.fake.health.limits.max_body_bytes = 2 * MIB;
    const id = await s.attachment({ status: "failed", errorCode: "too_large" }, { size: 5 * MIB });
    const state = async () => (await s.states([id])).get(id);
    const over = (mib: number): FileTextStateDto => ({ state: "failed", reason: "too_large", limitBytes: mib * MIB });
    await s.setLimits({ extractFileMaxMib: 4 });
    expect(await state()).toEqual(over(4));
    await s.app.extraction.health()!.checkNow();
    expect(await state()).toEqual(over(2));
    await s.setLimits({ extractFileMaxMib: 1 });
    expect(await state()).toEqual(over(1));
    await s.setLimits({ extractFileMaxMib: 128 });
    await s.fake.close();
    expect((await s.app.extraction.health()!.checkNow()).status).toBe("unreachable");
    expect(await state()).toEqual(over(2));
  });

  it("a file whose reading was stopped part of the way says so", async () => {
    const s = await scene();
    const id = await s.attachment({ status: "partial", pageCount: 3, segments: [{ number: 1, source: "text_layer" }, { number: 2, source: "none" }] });
    expect(await s.states([id])).toEqual(new Map<string, FileTextStateDto>([
      [id, { state: "partial", reason: "stopped", readPages: 2, pageCount: 3, unrecognizedPages: 1 }],
    ]));
  });

  it("recognising scanned pages again turns a finished file back to pending", async () => {
    const s = await scene();
    const scanned: SeedRow = { status: "done", segments: [{ number: 1, source: "text_layer" }, { number: 2, source: "none" }], pageCount: 2, pagesWithoutText: 1 };
    const id = await s.attachment(scanned);
    const item = await s.libraryFile(scanned);
    const both = async () => [(await s.states([id])).get(id), stateByItem(await s.libraryOf())[item]];
    expect(await both()).toEqual([DONE_STATE, DONE_STATE]);
    const res = await s.app.inject({ method: "POST", url: "/api/admin/extraction/rerecognize", cookies: await cookieOf(s.admin.id) });
    expect(res.statusCode, res.body).toBeLessThan(300);
    expect(await both()).toEqual([PENDING_STATE, PENDING_STATE]);
  });

  it("a waiting file of a copied note is waiting in the copy too", async () => {
    const s = await scene();
    const up = await seedUpload(s.db, s.uploadsDir, s.note.id, s.alice.id, undefined, { mime: PDF, fileName: "a.pdf" });
    await seedDoc(s.db, s.note.id, imageDoc([`/api/uploads/${up}`]));
    await seedExtraction(s.db, up, { status: "pending" });
    const copied = await s.app.inject({ method: "POST", url: `/api/notes/${s.note.id}/copy`, cookies: s.cookies, payload: {} });
    expect(copied.statusCode, copied.body).toBe(201);
    const noteId = (copied.json() as { id: string }).id;
    const { rows } = await s.pool.query<{ id: string }>(`select id from uploads where note_id = $1`, [noteId]);
    expect(rows).toHaveLength(1);
    const copyId = rows[0]!.id;
    expect(copyId).not.toBe(up);
    expect(await s.states([copyId, up], { noteId })).toEqual(new Map([[copyId, PENDING_STATE]]));
  });
});

describe("textState in the lists", () => {
  it("a note's references carry it on files the reader can open, and on nothing else", async () => {
    const s = await scene();
    const viewer = await seedUser(s.db);
    const g = await seedGroup(s.db, "G", [{ userId: s.alice.id, role: "admin" }]);
    const done = await s.libraryFile(DONE);
    const waiting = await s.libraryFile(null);
    const image = await s.libraryFile(null, { mime: "image/png" });
    // Alice is a member of this library and the viewer isn't.
    const elsewhere = await s.libraryFile(ENCRYPTED, { space: { groupId: g.id } });
    const [link] = await s.db.insert(spaceItems).values({ ownerId: s.alice.id, kind: "link", url: "https://example.com/" }).returning({ id: spaceItems.id });
    const target = await seedNote(s.db, { ownerId: s.alice.id });
    for (const item of [done, waiting, image, elsewhere, link!.id]) await s.refer(s.note.id, item);
    await s.db.insert(noteReferences).values({ noteId: s.note.id, targetNoteId: target.id, addedBy: s.alice.id });
    await seedShare(s.db, s.note.id, viewer.id, "viewer");

    const own = await s.referencesOf(s.alice.id);
    expect(stateByItem(own)).toStrictEqual({ [done]: DONE_STATE, [waiting]: PENDING_STATE, [image]: undefined, [elsewhere]: ENCRYPTED_STATE });
    expect(own).toHaveLength(6);
    expect(own.filter(r => "textState" in r)).toHaveLength(3);

    const shared = await s.referencesOf(viewer.id);
    expect(shared.filter(r => r.kind === "file" && !r.accessible)).toEqual([{ id: expect.any(String), kind: "file", accessible: false }]);
    expect(stateByItem(shared)).toStrictEqual({ [done]: DONE_STATE, [waiting]: PENDING_STATE, [image]: undefined });
    expect(shared.filter(r => "textState" in r)).toHaveLength(2);
  });

  it("a library list carries it on files, personal and group", async () => {
    const s = await scene();
    const g = await seedGroup(s.db, "G", [{ userId: s.alice.id, role: "admin" }]);
    for (const [space, base] of [[{ ownerId: s.alice.id }, "/api/spaces/me/items"], [{ groupId: g.id }, `/api/spaces/groups/${g.id}/items`]] as const) {
      const done = await s.libraryFile(DONE, { space });
      const image = await s.libraryFile(null, { space, mime: "image/png" });
      await s.db.insert(spaceItems).values({ ...space, kind: "link", url: "https://example.com/" });
      const files = await s.libraryOf(base);
      expect(stateByItem(files)).toStrictEqual({ [done]: DONE_STATE, [image]: undefined });
      expect(files.filter(i => "textState" in i)).toHaveLength(1);
      const links = await s.libraryOf(base, "link");
      expect(links).toHaveLength(1);
      expect(links[0]).not.toHaveProperty("textState");
    }
  });

  it("a conversation's references carry it in the GET and the POST answer", async () => {
    const s = await chatApp({ extractor: true });
    const alice = await seedUser(s.ctx.db);
    const file = await insertLibraryFile(s.ctx.db, { ownerId: alice.id });
    await seedItemExtraction(s.ctx.db, file, ENCRYPTED);
    const note = await seedNote(s.ctx.db, { ownerId: alice.id });
    const url = `/api/ai/chat/conversations/${await s.create(alice)}/references`;
    const added = await s.call(alice, "POST", url, { targets: [{ kind: "item", itemId: file }, { kind: "note", noteId: note.id }] });
    expect(added.statusCode, added.body).toBe(200);
    const { references } = added.json() as { references: NoteReferenceDto[] };
    expect(stateByItem(references)).toEqual({ [file]: ENCRYPTED_STATE });
    expect(references.find(r => r.kind === "note")).not.toHaveProperty("textState");
    expect((await s.call(alice, "GET", url)).json()).toEqual({ references });
  });

  it("without an extractor a note's states are empty and no list has the key, also with rows from before", async () => {
    const s = await scene({ configured: false });
    const item = await s.libraryFile(ENCRYPTED);
    await s.refer(s.note.id, item);
    expect(await s.states([await s.attachment(DONE), await s.attachment({ status: "pending" }), await s.attachment(null)])).toEqual(new Map());
    for (const list of [await s.referencesOf(s.alice.id), await s.libraryOf()]) {
      expect(Object.keys(stateByItem(list))).toEqual([item]);
      expect(JSON.stringify(list)).not.toContain("textState");
    }

    const chat = await chatApp();
    const bob = await seedUser(chat.ctx.db);
    const file = await insertLibraryFile(chat.ctx.db, { ownerId: bob.id });
    await seedItemExtraction(chat.ctx.db, file, ENCRYPTED);
    const url = `/api/ai/chat/conversations/${await chat.create(bob)}/references`;
    for (const res of [await chat.call(bob, "POST", url, { targets: [{ kind: "item", itemId: file }] }), await chat.call(bob, "GET", url)]) {
      expect(res.body).toContain(file);
      expect(res.body).not.toContain("textState");
    }
  });

  it("the MCP lists don't carry it", async () => {
    const s = await scene();
    const item = await s.libraryFile(ENCRYPTED);
    await s.refer(s.note.id, item);
    const auth = { cookie: s.cookies[SESSION_COOKIE]! };
    for (const [name, args] of [["list_note_references", { note_id: s.note.id }], ["list_space_items", { note_id: s.note.id, kind: "file" }]] as const) {
      const res = await mcpPost(s.app, rpc("tools/call", { name, arguments: args }), auth);
      expect(res.statusCode).toBe(200);
      expect(res.body, name).toContain(item);
      expect(res.body, name).not.toContain("textState");
    }
  });
});
