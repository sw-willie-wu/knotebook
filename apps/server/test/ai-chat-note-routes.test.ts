import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { ChatMessageStatus, ChatNoteCreatedDto, ChatNoteDto, ChatNoteReason } from "@knotebook/shared";
import { createFromDraft, type ChatNoteDeps, type CreatingNotes } from "../src/ai/chat/notes/create.js";
import { loadChatNotes } from "../src/ai/chat/notes/view.js";
import { insertChatNoteInTx } from "../src/ai/chat/tx/notes.js";
import { noopCollabHooks } from "../src/collab/hooks.js";
import { publicUrlIssuer } from "../src/config.js";
import { aiChatNotes, aiConversations, aiMessages, folders, groupMembers, groups, notes } from "../src/db/schema.js";
import type { GroupTestHook } from "../src/groups/test-hook.js";
import type { Limiters } from "../src/http/limiters.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { buildMcpToolCtx } from "../src/mcp/session-ctx.js";
import { NoteWriteService } from "../src/notes/editing/write-service.js";
import { until } from "./ai-chat-helpers.js";
import { cookieOf, seedGroup, seedNote, seedRole, seedShare, seedUser, setMemberRole, type SeededUser } from "./group-helpers.js";
import { buildCollabTestApp, freshLimiters, testConfig, testEditingRuntime } from "./helpers.js";

const BASE = publicUrlIssuer(testConfig.publicUrl);
const OWN = { groupId: null, folderId: null };

/** Resolves `reached` when somebody waits, and lets them go on with `open()`. */
function gate() {
  let open!: () => void;
  let arrive!: () => void;
  const opened = new Promise<void>(r => (open = r));
  const reached = new Promise<void>(r => (arrive = r));
  return { open, reached, wait: async () => (arrive(), opened) };
}

class HookedWrites extends NoteWriteService {
  before: (() => Promise<void>) | undefined;
  override async createWithContent(...args: Parameters<NoteWriteService["createWithContent"]>): ReturnType<NoteWriteService["createWithContent"]> {
    await this.before?.();
    return super.createWithContent(...args);
  }
}

async function scene(o: { editLimit?: number } = {}) {
  let groupHook: GroupTestHook | undefined;
  const edit = new FixedWindowLimiter({ limit: o.editLimit ?? 1_000, windowMs: 60_000 });
  const ctx = await buildCollabTestApp({ limiters: { edit }, groupTestHook: async (point, c) => groupHook?.(point, c) });
  const { db } = ctx;
  const [alice, bob, carol] = await Promise.all([seedUser(db), seedUser(db), seedUser(db)]);
  const writes = new HookedWrites({ db, collab: ctx.collab, editing: testEditingRuntime, versions: ctx.collab.versions });
  const mcp = {
    db, config: testConfig, collab: ctx.collab, editing: testEditingRuntime, limiters: freshLimiters({ edit }) as Limiters, writes,
    collabHooks: noopCollabHooks, uploadsDir: ctx.uploadsDir, storageLockTimeoutMs: 5_000, versions: ctx.collab.versions,
  };
  const creating: CreatingNotes = new Set();
  const run = (draftId: string, i: { by?: SeededUser; automatic?: boolean; title?: string; place?: { groupId: string | null; folderId: string | null }; hook?: ChatNoteDeps["draftFoundTestHook"] } = {}) => {
    const by = i.by ?? alice;
    if (i.automatic) creating.add(draftId);
    return createFromDraft({ db, creating, ...(i.hook ? { draftFoundTestHook: i.hook } : {}) }, {
      ctx: buildMcpToolCtx(ctx.app, mcp, BASE, { log: ctx.app.log, userId: by.id, userHandle: by.handle, tokenId: null, authKind: "session", tokenScope: null }),
      draftId, title: i.title ?? "Trip", place: i.place ?? OWN, automatic: i.automatic ?? false,
    });
  };

  const [conversation] = await db.insert(aiConversations).values({ userId: alice.id }).returning();
  const conversationId = conversation!.id;
  let seq = 0;
  const message = async (m: { role?: "user" | "assistant"; text?: string; status?: ChatMessageStatus; sources?: string[] } = {}) => {
    const [row] = await db.insert(aiMessages).values({ conversationId, seq: ++seq, role: m.role ?? "assistant", text: m.text ?? "Here it is.", status: m.status ?? "complete", code: m.status === "error" ? "internal" : null, sourceNoteIds: m.sources ?? [] }).returning();
    return row!.id;
  };
  const draft = async (n: { title?: string; markdown?: string; groupId?: string; sources?: string[]; leftOut?: number; reason?: ChatNoteReason } = {}) => {
    const messageId = await message();
    const id = randomUUID();
    await db.transaction(tx => insertChatNoteInTx(tx, { id, messageId, title: n.title ?? "Draft title", markdown: n.markdown ?? "Take the train.", groupId: n.groupId ?? null, sourceNoteIds: n.sources ?? [], leftOut: n.leftOut ?? 0, reason: n.reason ?? null }));
    return { id, messageId };
  };
  const row = async (id: string) => (await db.select().from(aiChatNotes).where(eq(aiChatNotes.id, id)))[0];
  const view = async (messageId: string, by = alice): Promise<ChatNoteDto | undefined> => (await loadChatNotes(db, by.id, [messageId], creating)).get(messageId);
  const noteIds = async () => (await db.select({ id: notes.id }).from(notes)).map(n => n.id);
  const call = async (method: "GET" | "POST" | "PATCH", url: string, payload?: Record<string, unknown>, by: SeededUser = alice) =>
    ctx.app.inject({ method, url, cookies: await cookieOf(by.id), ...(payload ? { payload } : {}) });
  const create = (id: string, body: Record<string, unknown> = {}, by?: SeededUser) => call("POST", `/api/ai/chat/notes/${id}/create`, { title: "Trip", ...body }, by);
  const setState = (id: string, state: string, by?: SeededUser) => call("PATCH", `/api/ai/chat/notes/${id}`, { state }, by);
  const save = (id: string, body: Record<string, unknown> = {}, by?: SeededUser) => call("POST", `/api/ai/chat/messages/${id}/note`, { title: "Trip", ...body }, by);
  const contentOf = async (noteId: string): Promise<string> => (await call("GET", `/api/notes/${noteId}/content`)).body;

  /** Keeps what the statement locks until the returned function is called. */
  const lock = async (statement: string): Promise<() => Promise<void>> => {
    const held = gate();
    const tx = db.transaction(async t => {
      await t.execute(sql.raw(statement));
      await held.wait();
    });
    await held.reached;
    return async () => {
      held.open();
      await tx;
    };
  };
  const someoneWaits = () =>
    until("a query waiting for a lock", async () => (await db.execute(sql`select 1 from pg_stat_activity where datname = current_database() and wait_event_type = 'Lock'`)).rows.length > 0);
  /** The first `times` updates that mark a draft as created fail. */
  const failMarking = async (times: number) => {
    await db.execute(sql.raw(`
      create sequence marks;
      create function fail_mark() returns trigger language plpgsql as $$ begin
        if new.state = 'created' and nextval('marks') <= ${times} then raise exception 'no'; end if;
        return new;
      end $$;
      create trigger fail_mark before update on ai_chat_notes for each row execute function fail_mark();`));
  };
  return { ctx, db, alice, bob, carol, writes, creating, run, conversationId, message, draft, row, view, noteIds, call, create, setState, save, contentOf, lock, someoneWaits, failMarking, setGroupHook: (h: GroupTestHook) => (groupHook = h) };
}

const failed = (r: { statusCode: number; json(): unknown }) => [r.statusCode, (r.json() as { error: { code: string } }).error.code];

describe("creating from a draft", () => {
  it("makes the note as the person with the chat label, keeps the draft's text, and answers a second request with the same note", async () => {
    const s = await scene();
    const source = await seedNote(s.db, { ownerId: s.alice.id }, { title: "Rail plan" });
    const d = await s.draft({ markdown: `See /notes/${source.id} first.\n\n![x](https://evil.example/a.png)`, sources: [source.id] });
    const res = await s.create(d.id, { title: "  My trip " });
    expect(res.statusCode).toBe(200);
    const created = res.json() as ChatNoteCreatedDto;
    expect(created).toEqual({ note: { id: expect.any(String), title: "My trip", path: `/n/${s.alice.handle}/my-trip` }, leftOut: 1 });

    const [note] = await s.db.select().from(notes).where(eq(notes.id, created.note.id));
    expect(note).toMatchObject({ title: "My trip", ownerId: s.alice.id, lastEditedBy: s.alice.id, lastEditedAgentLabel: "AI-chat" });
    const content = await s.contentOf(created.note.id);
    expect(content).not.toContain("evil.example");
    expect(content).toContain("Sources: ");
    // Once from the bare path and once from the line of sources.
    expect(content.split(`](/notes/${source.id})`)).toHaveLength(3);

    expect(await s.row(d.id)).toMatchObject({ state: "created", noteId: created.note.id, automatic: false, leftOut: 1, reason: null, title: "Draft title", markdown: expect.stringContaining("evil.example") });
    const again = await s.create(d.id, { title: "Other" });
    expect([again.statusCode, again.json()]).toEqual([200, created]);
    expect((await s.noteIds()).sort()).toEqual([source.id, created.note.id].sort());
  });

  it("goes into the group and folder asked for", async () => {
    const s = await scene();
    const g = await seedGroup(s.db, "Team", [{ userId: s.alice.id, role: "member" }]);
    const [folder] = await s.db.insert(folders).values({ kind: "group", groupId: g.id, name: "Trips" }).returning();
    const suggested = await seedGroup(s.db, "Other", [{ userId: s.alice.id, role: "member" }]);
    const d = await s.draft({ groupId: suggested.id });
    const res = await s.create(d.id, { group_id: g.id.toUpperCase(), folder_id: folder!.id });
    expect(res.statusCode).toBe(200);
    const { note } = res.json() as ChatNoteCreatedDto;
    expect(note.path).toBe(`/g/${g.id}/trip`);
    expect((await s.db.select({ groupId: notes.groupId, folderId: notes.folderId }).from(notes).where(eq(notes.id, note.id)))[0]).toEqual({ groupId: g.id, folderId: folder!.id });
    // The row keeps where the note went, not where it was meant to go.
    expect((await s.row(d.id))!.groupId).toBe(g.id);
    const own = await s.draft({ groupId: suggested.id });
    expect((await s.create(own.id)).statusCode).toBe(200);
    expect((await s.row(own.id))!.groupId).toBeNull();
  });

  it("the right to create taken away since the draft, a missing group and a missing folder are refused, and the draft stays", async () => {
    const s = await scene();
    const g = await seedGroup(s.db, "Team", [{ userId: s.alice.id, role: "member" }]);
    const d = await s.draft({ groupId: g.id });
    expect((await s.view(d.messageId))!.group).toEqual({ id: g.id, name: "Team", members: 1 });
    await setMemberRole(s.db, g.id, s.alice.id, await seedRole(s.db, g.id, "Reader", { canRead: true }));
    expect(failed(await s.create(d.id, { group_id: g.id }))).toEqual([403, "forbidden"]);
    expect((await s.view(d.messageId))!.group).toBeNull();
    expect(failed(await s.create(d.id, { group_id: randomUUID() }))).toEqual([404, "group_not_found"]);
    expect(failed(await s.create(d.id, { folder_id: randomUUID() }))).toEqual([404, "folder_not_found"]);
    expect(failed(await s.create(d.id, { folder_id: "nope" }))).toEqual([404, "folder_not_found"]);
    const [folder] = await s.db.insert(folders).values({ kind: "personal", ownerId: s.alice.id, name: "Mine" }).returning();
    expect(failed(await s.create(d.id, { folder_id: folder!.id, group_id: g.id }))).toEqual([400, "folder_cross_space"]);
    expect(await s.row(d.id)).toMatchObject({ state: "draft", noteId: null, reason: null });
    expect(await s.noteIds()).toEqual([]);
    // None of the refusals keeps the draft held.
    expect((await s.create(d.id)).statusCode).toBe(200);
  });

  it("content that is empty once outside images are gone is refused", async () => {
    const s = await scene();
    const d = await s.draft({ markdown: "![x](https://evil.example/a.png)" });
    expect(failed(await s.create(d.id))).toEqual([400, "empty_content"]);
    expect(await s.noteIds()).toEqual([]);
  });

  it("the write limit counts, and a request that finds the note already made doesn't", async () => {
    const s = await scene({ editLimit: 1 });
    const [one, two] = [await s.draft(), await s.draft()];
    expect((await s.create(one.id)).statusCode).toBe(200);
    expect(failed(await s.create(two.id))).toEqual([429, "too_many_requests"]);
    expect((await s.create(one.id)).statusCode).toBe(200);
    expect(failed(await s.setState(two.id, "dropped"))).toEqual([429, "too_many_requests"]);
  });

  it("bad bodies are 400 and create nothing", async () => {
    const s = await scene();
    const d = await s.draft();
    for (const body of [{ title: " " }, { title: "a\nb" }, { title: "a\u0000b" }, { title: "x".repeat(201) }, { group_id: "nope" }, { content: "x" }]) {
      expect(failed(await s.create(d.id, body)), JSON.stringify(body)).toEqual([400, "invalid_body"]);
    }
    expect(failed(await s.setState(d.id, "created"))).toEqual([400, "invalid_body"]);
    expect(await s.noteIds()).toEqual([]);
  });

  it("someone else's draft and answer are 404, like a missing one, also while the draft is being created", async () => {
    const s = await scene();
    const d = await s.draft();
    for (const id of [d.id, randomUUID(), "nope"]) {
      expect(failed(await s.create(id, {}, s.bob))).toEqual([404, "not_found"]);
      expect(failed(await s.setState(id, "dropped", s.bob))).toEqual([404, "not_found"]);
    }
    for (const id of [d.messageId, randomUUID(), "nope"]) expect(failed(await s.save(id, {}, s.bob))).toEqual([404, "not_found"]);
    s.creating.add(d.id);
    expect(await s.run(d.id, { by: s.bob })).toMatchObject({ status: 404 });
    expect(s.creating.has(d.id)).toBe(true);
    s.creating.delete(d.id);
    expect(await s.view(d.messageId, s.bob)).toBeUndefined();
    expect(await s.row(d.id)).toMatchObject({ state: "draft", reason: null });
    expect(await s.noteIds()).toEqual([]);
  });

  it("needs a session", async () => {
    const s = await scene();
    const d = await s.draft();
    for (const [method, url] of [["POST", `/api/ai/chat/notes/${d.id}/create`], ["PATCH", `/api/ai/chat/notes/${d.id}`], ["POST", `/api/ai/chat/messages/${d.messageId}/note`]] as const) {
      expect((await s.ctx.app.inject({ method, url, payload: {} })).statusCode).toBe(401);
    }
  });
});

describe("two things at once", () => {
  it("of two requests one makes the note and the other is told to wait", async () => {
    const s = await scene();
    const d = await s.draft();
    const g = gate();
    s.writes.before = g.wait;
    const first = s.run(d.id);
    await g.reached;
    expect(await s.run(d.id)).toMatchObject({ ok: false, status: 409, code: "server_busy" });
    // The refused request must not have released the first one's hold.
    expect(await s.view(d.messageId)).toMatchObject({ state: "draft", creating: true });
    g.open();
    expect(await first).toMatchObject({ ok: true });
    expect(await s.noteIds()).toHaveLength(1);
    expect(s.creating.size).toBe(0);
    const after = await s.view(d.messageId);
    expect(after!.state).toBe("created");
    expect(after).not.toHaveProperty("creating");
  });

  it("a request that found the draft before another one finished answers with that note", async () => {
    const s = await scene();
    const d = await s.draft();
    const g = gate();
    const late = s.run(d.id, { hook: g.wait, title: "Late" });
    await g.reached;
    const first = await s.run(d.id);
    g.open();
    expect(await late).toEqual(first);
    expect(await s.noteIds()).toHaveLength(1);
  });

  it("cancel while the note is being created is 409 server_busy over the routes, and the note is then shown", async () => {
    const s = await scene();
    const team = await seedGroup(s.db, "Team", [{ userId: s.alice.id, role: "member" }]);
    const d = await s.draft();
    const g = gate();
    s.setGroupHook(async point => {
      if (point === "membership-checked") await g.wait();
    });
    const creation = s.create(d.id, { group_id: team.id });
    await g.reached;
    expect(failed(await s.setState(d.id, "dropped"))).toEqual([409, "server_busy"]);
    expect(failed(await s.create(d.id))).toEqual([409, "server_busy"]);
    expect(failed(await s.setState(d.id, "dropped", s.bob))).toEqual([404, "not_found"]);
    g.open();
    const { note } = (await creation).json() as ChatNoteCreatedDto;
    expect(await s.view(d.messageId)).toMatchObject({ state: "created", note: { id: note.id } });
    expect(failed(await s.setState(d.id, "dropped"))).toEqual([409, "conflict"]);
  });

  it("a cancel that crossed the start of the creation reads as being created, and the row is still marked", async () => {
    const s = await scene();
    const d = await s.draft();
    const g = gate();
    s.writes.before = g.wait;
    const creation = s.run(d.id);
    await g.reached;
    await s.db.update(aiChatNotes).set({ state: "dropped" }).where(eq(aiChatNotes.id, d.id));
    expect(await s.view(d.messageId)).toMatchObject({ state: "draft", creating: true });
    g.open();
    const out = await creation;
    expect(await s.row(d.id)).toMatchObject({ state: "created", noteId: out.ok ? out.created.note.id : "" });
  });

  it("the conversation deleted during the creation: the note is there and the answer is ok", async () => {
    const s = await scene();
    const d = await s.draft();
    const g = gate();
    s.writes.before = g.wait;
    const creation = s.run(d.id, { automatic: true });
    await g.reached;
    await s.db.delete(aiConversations).where(eq(aiConversations.id, s.conversationId));
    g.open();
    const out = await creation;
    expect(out.ok && [out.created.note.id]).toEqual(await s.noteIds());
    expect(s.creating.size).toBe(0);
  });

  it.each(["ends", "starts"])("a creation that %s while the drafts are being read is shown as being created", async what => {
    const s = await scene();
    const d = await s.draft();
    if (what === "ends") s.creating.add(d.id);
    const release = await s.lock("lock table ai_chat_notes in access exclusive mode");
    const reading = s.view(d.messageId);
    await s.someoneWaits();
    if (what === "ends") s.creating.delete(d.id);
    else s.creating.add(d.id);
    await release();
    expect(await reading).toMatchObject({ state: "draft", creating: true });
  });
});

describe("when something fails", () => {
  it.each([false, true])("marking fails once: the second try marks it (automatic %s)", async automatic => {
    const s = await scene();
    const d = await s.draft({ reason: "group_not_named" });
    await s.failMarking(1);
    expect(await s.run(d.id, { automatic })).toMatchObject({ ok: true });
    expect(await s.row(d.id)).toMatchObject({ state: "created", noteId: (await s.noteIds())[0], automatic, reason: null });
  });

  it.each([false, true])("marking fails twice: the note is answered, not `failed`, and the draft is let go (automatic %s)", async automatic => {
    const s = await scene();
    const d = await s.draft();
    await s.failMarking(2);
    const out = await s.run(d.id, { automatic });
    expect(out.ok && [out.created.note.id]).toEqual(await s.noteIds());
    expect(await s.row(d.id)).toMatchObject({ state: "draft", reason: null });
    expect(s.creating.size).toBe(0);
  });

  it("the group is gone by the time the draft is marked: it is marked all the same", async () => {
    const s = await scene();
    const g = await seedGroup(s.db, "Team", [{ userId: s.alice.id, role: "member" }]);
    const d = await s.draft();
    const release = await s.lock(`select 1 from ai_chat_notes where id = '${d.id}' for update`);
    const creation = s.run(d.id, { place: { groupId: g.id, folderId: null } });
    await s.someoneWaits();
    const [noteId] = await s.noteIds();
    await s.db.update(notes).set({ groupId: null, ownerId: s.alice.id }).where(eq(notes.id, noteId!));
    await s.db.delete(groups).where(eq(groups.id, g.id));
    await release();
    expect(await creation).toMatchObject({ ok: true });
    expect(await s.row(d.id)).toMatchObject({ state: "created", noteId, groupId: null });
  });

  it.each([false, true])("an unexpected error gives 500, lets the draft go, and it can be created again (automatic %s)", async automatic => {
    const s = await scene();
    const d = await s.draft();
    s.writes.before = () => Promise.reject(new Error("boom"));
    expect(await s.run(d.id, { automatic })).toEqual({ ok: false, status: 500, code: "internal", message: "Couldn't create the note." });
    expect(s.creating.size).toBe(0);
    expect(await s.row(d.id)).toMatchObject({ state: "draft", reason: automatic ? "failed" : null });
    s.writes.before = undefined;
    const second = await s.run(d.id, { automatic });
    expect(second).toMatchObject({ ok: true });
    expect(await s.row(d.id)).toMatchObject({ state: "created", reason: null });
    expect(await s.run(d.id)).toEqual(second);
  });

  it("an error before the draft is held is a 500 too and holds nothing", async () => {
    const s = await scene();
    const d = await s.draft();
    expect(await s.run(d.id, { hook: () => Promise.reject(new Error("boom")) })).toMatchObject({ status: 500 });
    expect(s.creating.size).toBe(0);
  });

  it("an automatic creation that is refused also leaves `failed`", async () => {
    const s = await scene();
    const d = await s.draft();
    expect(await s.run(d.id, { automatic: true, place: { groupId: randomUUID(), folderId: null } })).toMatchObject({ status: 404, code: "group_not_found" });
    expect(await s.view(d.messageId)).toMatchObject({ state: "draft", reason: "failed" });
  });

  it.each(["failed", "created"])("the draft is held until `%s` is in the row", async what => {
    const s = await scene();
    const d = await s.draft();
    const g = gate();
    s.writes.before = async () => {
      await g.wait();
      if (what === "failed") throw new Error("boom");
    };
    const creation = s.run(d.id, { automatic: true });
    await g.reached;
    const release = await s.lock(`select 1 from ai_chat_notes where id = '${d.id}' for update`);
    g.open();
    await s.someoneWaits();
    expect(s.creating.has(d.id)).toBe(true);
    await release();
    await creation;
    expect(s.creating.size).toBe(0);
    expect(await s.row(d.id)).toMatchObject(what === "failed" ? { state: "draft", reason: "failed" } : { state: "created", automatic: true });
  });
});

describe("cancel and look again", () => {
  it("a dropped draft can still be created, as from a card left open in another tab", async () => {
    const s = await scene();
    const d = await s.draft();
    await s.setState(d.id, "dropped");
    expect((await s.create(d.id)).statusCode).toBe(200);
    expect((await s.row(d.id))!.state).toBe("created");
  });

  it("drops, brings back with its text, and refuses both once the note is made", async () => {
    const s = await scene();
    const d = await s.draft({ leftOut: 2 });
    const dropped = await s.setState(d.id, "dropped");
    expect([dropped.statusCode, dropped.json()]).toEqual([200, { id: d.id, state: "dropped", title: "Draft title", markdown: "Take the train.", group: null, leftOut: 2, sources: [], unavailableSources: 0 }]);
    expect((await s.setState(d.id.toUpperCase(), "draft")).json()).toMatchObject({ state: "draft", markdown: "Take the train." });
    await s.create(d.id);
    for (const state of ["dropped", "draft"]) expect(failed(await s.setState(d.id, state))).toEqual([409, "conflict"]);
    expect((await s.row(d.id))!.state).toBe("created");
  });
});

describe("what the page gets", () => {
  it("a created note: its title now and its place, no text; in the trash; deleted for good", async () => {
    const s = await scene();
    const d = await s.draft();
    const out = await s.run(d.id, { automatic: true });
    const id = out.ok ? out.created.note.id : "";
    await s.db.update(notes).set({ title: "Renamed" }).where(eq(notes.id, id));
    const base = { id: d.id, state: "created", group: null, leftOut: 0, sources: [], unavailableSources: 0, automatic: true };
    const path = `/n/${s.alice.handle}/trip`;
    expect(await s.view(d.messageId)).toEqual({ ...base, title: "Renamed", note: { id, path, trashed: false, canDelete: true } });
    await s.db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, id));
    expect(await s.view(d.messageId)).toMatchObject({ note: { id, path, trashed: true } });
    expect((await s.create(d.id)).json()).toMatchObject({ note: { id } });
    await s.db.delete(notes).where(eq(notes.id, id));
    expect(await s.view(d.messageId)).toEqual({ ...base, title: "Draft title" });
    expect(failed(await s.create(d.id))).toEqual([409, "conflict"]);
    expect(await s.noteIds()).toEqual([]);
  });

  it("a group note: the readers counted, and nothing about it once it is out of reach", async () => {
    const s = await scene();
    const g = await seedGroup(s.db, "Team", [{ userId: s.alice.id, role: "member" }, { userId: s.bob.id, role: "admin" }, { userId: s.carol.id, role: "member" }]);
    await setMemberRole(s.db, g.id, s.carol.id, await seedRole(s.db, g.id, "Blind", { canManageGroup: true }));
    const d = await s.draft({ groupId: g.id });
    expect((await s.view(d.messageId))!.group).toEqual({ id: g.id, name: "Team", members: 2 });
    await s.create(d.id, { group_id: g.id });
    expect(await s.view(d.messageId)).toMatchObject({ group: { id: g.id, name: "Team", members: 2 }, note: { canDelete: false } });
    // A member who can't delete can't see the group's trash.
    await s.db.update(notes).set({ deletedAt: new Date() });
    expect(await s.view(d.messageId)).not.toHaveProperty("note");
    await s.db.update(notes).set({ deletedAt: null });
    await s.db.delete(groupMembers).where(eq(groupMembers.userId, s.alice.id));
    const gone = await s.view(d.messageId);
    expect(gone).toMatchObject({ state: "created", title: "Draft title", group: null });
    expect(gone).not.toHaveProperty("note");
    expect(failed(await s.create(d.id))).toEqual([409, "conflict"]);
  });

  it("a deleted group: the draft suggests the person's own space, also when it goes before the draft is stored", async () => {
    const s = await scene();
    const g = await seedGroup(s.db, "Team", [{ userId: s.alice.id, role: "member" }]);
    const d = await s.draft({ groupId: g.id });
    await s.db.delete(groups).where(eq(groups.id, g.id));
    expect(await s.view(d.messageId)).toMatchObject({ state: "draft", group: null });
    const later = await s.draft({ groupId: g.id });
    expect(await s.view(later.messageId)).toMatchObject({ state: "draft", group: null });
  });

  it("sources the person can read now, in order, and the number of the others", async () => {
    const s = await scene();
    const own = await seedNote(s.db, { ownerId: s.alice.id }, { title: "Own" });
    const shared = await seedNote(s.db, { ownerId: s.bob.id }, { title: "Shared" });
    const secret = await seedNote(s.db, { ownerId: s.bob.id }, { title: "Secret" });
    await seedShare(s.db, shared.id, s.alice.id, "viewer");
    const d = await s.draft({ sources: [shared.id, secret.id, own.id], reason: "limit" });
    expect(await s.view(d.messageId)).toMatchObject({ sources: [{ noteId: shared.id, title: "Shared", groupId: null }, { noteId: own.id, title: "Own", groupId: null }], unavailableSources: 1, reason: "limit" });
    const { note } = (await s.create(d.id)).json() as ChatNoteCreatedDto;
    const content = await s.contentOf(note.id);
    expect(content.indexOf(shared.id)).toBeGreaterThan(-1);
    expect(content.indexOf(own.id)).toBeGreaterThan(content.indexOf(shared.id));
    expect(content).not.toContain(secret.id);
  });

  it("a group note names only sources from the same group", async () => {
    const s = await scene();
    const g = await seedGroup(s.db, "Team", [{ userId: s.alice.id, role: "member" }]);
    const own = await seedNote(s.db, { ownerId: s.alice.id }, { title: "Own" });
    const team = await seedNote(s.db, { groupId: g.id }, { title: "Shared plan" });
    const d = await s.draft({ groupId: g.id, sources: [own.id, team.id] });
    const { note } = (await s.create(d.id, { group_id: g.id })).json() as ChatNoteCreatedDto;
    const content = await s.contentOf(note.id);
    expect(content).toContain(team.id);
    expect(content).not.toContain(own.id);
  });
});

describe("titles of the notes it points to", () => {
  it.each(["a draft for their own space", "a draft for that group", "an answer"])("%s: put into a group, only that group's notes get theirs; in their own space, all", async from => {
    const s = await scene();
    const [sales, other] = await Promise.all(["Sales", "Other"].map(name => seedGroup(s.db, name, [{ userId: s.alice.id, role: "member" }])));
    const [own, ours, theirs] = await Promise.all([seedNote(s.db, { ownerId: s.alice.id }, { title: "Private title" }), seedNote(s.db, { groupId: sales!.id }, { title: "Team plan" }), seedNote(s.db, { groupId: other!.id }, { title: "Other title" })]);
    const text = `Own [/notes/${own.id}#b-1].\n\nOurs /notes/${ours.id}.\n\nTheirs /notes/${theirs.id}.`;
    const make = async (body: Record<string, unknown>) => {
      const res = from === "an answer" ? await s.save(await s.message({ text }), body) : await s.create((await s.draft({ markdown: text, ...(from === "a draft for that group" ? { groupId: sales!.id } : {}) })).id, body);
      expect([200, 201], res.body).toContain(res.statusCode);
      return s.contentOf((res.json() as ChatNoteCreatedDto).note.id);
    };
    const shared = await make({ group_id: sales!.id });
    for (const part of ["Own.", `Ours [Team plan](/notes/${ours.id}).`, "Theirs."]) expect(shared).toContain(part);
    for (const hidden of ["Private title", "Other title", own.id, theirs.id]) expect(shared).not.toContain(hidden);
    const personal = await make({});
    for (const part of [`[Private title](/notes/${own.id}#b-1)`, `[Team plan](/notes/${ours.id})`, `[Other title](/notes/${theirs.id})`]) expect(personal).toContain(part);
  });

  it("a draft that is nothing but the address of a note outside the group can't be put there, and stays", async () => {
    const s = await scene();
    const sales = await seedGroup(s.db, "Sales", [{ userId: s.alice.id, role: "member" }]);
    const own = await seedNote(s.db, { ownerId: s.alice.id }, { title: "Private title" });
    const d = await s.draft({ markdown: `/notes/${own.id}` });
    expect(failed(await s.create(d.id, { group_id: sales.id }))).toEqual([400, "empty_content"]);
    expect(await s.row(d.id)).toMatchObject({ state: "draft" });
  });
});

describe("saving an answer", () => {
  it("makes a note of the stored text, with a bare path as a link", async () => {
    const s = await scene();
    const source = await seedNote(s.db, { ownerId: s.alice.id }, { title: "Rail plan" });
    const id = await s.message({ text: `The plan is in /notes/${source.id}`, sources: [source.id] });
    const res = await s.save(id);
    expect(res.statusCode).toBe(201);
    const { note, leftOut } = res.json() as ChatNoteCreatedDto;
    expect([note.title, note.path, leftOut]).toEqual(["Trip", `/n/${s.alice.handle}/trip`, 0]);
    expect((await s.contentOf(note.id)).split(`](/notes/${source.id})`)).toHaveLength(3);
  });

  it("an answer that read nothing names the sources of the newest earlier one that did", async () => {
    const s = await scene();
    const [old, earlier, later] = await Promise.all(["Old", "Earlier", "Later"].map(title => seedNote(s.db, { ownerId: s.alice.id }, { title })));
    await s.message({ sources: [old!.id] });
    await s.message({ sources: [earlier!.id] });
    const id = await s.message({ text: "Shorter." });
    await s.message({ sources: [later!.id] });
    const { note } = (await s.save(id)).json() as ChatNoteCreatedDto;
    const content = await s.contentOf(note.id);
    expect([old, earlier, later].map(n => content.includes(n!.id))).toEqual([false, true, false]);
  });

  it("a question, an empty answer and one that ended in an error can't be saved; a stopped one can", async () => {
    const s = await scene();
    for (const m of [{ role: "user" as const, text: "Why?" }, { text: "" }, { text: " \n" }, { status: "error" as const, text: "Half" }]) {
      expect(failed(await s.save(await s.message(m)))).toEqual([404, "not_found"]);
    }
    expect((await s.save(await s.message({ status: "stopped", text: "Half" }))).statusCode).toBe(201);
    expect(await s.noteIds()).toHaveLength(1);
  });

  it("refusals and unexpected errors come back as for a draft", async () => {
    const s = await scene();
    const id = await s.message();
    expect(failed(await s.save(id, { group_id: randomUUID() }))).toEqual([404, "group_not_found"]);
    expect(failed(await s.save(id, { title: "" }))).toEqual([400, "invalid_body"]);
    const g = await seedGroup(s.db, "Team", [{ userId: s.alice.id, role: "member" }]);
    s.setGroupHook(() => Promise.reject(new Error("boom")));
    expect(failed(await s.save(id, { group_id: g.id }))).toEqual([500, "internal"]);
  });
});
