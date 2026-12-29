/** #779: suggested changes to notes: who sees them, and writing, dropping and reverting them. */
import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { eq } from "drizzle-orm";
import * as Y from "yjs";
import { YDOC_FRAGMENT, topLevelBlocks, type ChatNoteEditsDto, type EditActionResult, type EditSuggestionDto } from "@knotebook/shared";
import { applySuggestions, type ApplyingEdits } from "../src/ai/edits/service.js";
import { storeSuggestionsInTx } from "../src/ai/edits/tx/suggestions.js";
import type { AnyPartialBlock, EditTarget, NoteSuggestions, PlannedEdit } from "../src/ai/edits/types.js";
import { loadChatEdits } from "../src/ai/edits/view.js";
import { noopCollabHooks } from "../src/collab/hooks.js";
import { publicUrlIssuer } from "../src/config.js";
import { aiConversations, aiEditSuggestions, aiMessages, noteAiEdits, notes, siteSettings } from "../src/db/schema.js";
import type { Limiters } from "../src/http/limiters.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { buildMcpToolCtx } from "../src/mcp/session-ctx.js";
import { topLevelFingerprints } from "../src/notes/editing/fingerprint.js";
import { loadNoteDoc } from "../src/notes/editing/read.js";
import type * as Fingerprint from "../src/notes/editing/fingerprint.js";
import { NoteWriteService } from "../src/notes/editing/write-service.js";
import { cookieOf, seedGroup, seedNote, seedRole, seedShare, seedUser, setMemberRole, type SeededUser } from "./group-helpers.js";
import { buildCollabTestApp, freshLimiters, testConfig, testEditingRuntime } from "./helpers.js";

const fingerprintPasses = vi.hoisted(() => ({ n: 0 }));
vi.mock("../src/notes/editing/fingerprint.js", async importOriginal => {
  const real = await importOriginal<typeof Fingerprint>();
  return {
    ...real,
    topLevelFingerprints: (...args: Parameters<typeof real.topLevelFingerprints>) => {
      fingerprintPasses.n++;
      return real.topLevelFingerprints(...args);
    },
  };
});

const P = (id: string, content: string): AnyPartialBlock => ({ id, type: "paragraph", content });
const text = (content: string): AnyPartialBlock => ({ type: "paragraph", content });
const NOTE = [P("p1", "one"), P("p2", "two"), P("p3", "three"), P("p4", "four")];
const TEXTS = ["one", "two", "three", "four"];

/** Resolves `reached` when somebody waits, and lets them go on with `open()`. */
function gate() {
  let open!: () => void;
  let arrive!: () => void;
  const opened = new Promise<void>(r => (open = r));
  const reached = new Promise<void>(r => (arrive = r));
  return { open, reached, wait: async () => (arrive(), opened) };
}

/** The service the direct calls write through. */
class HookedWrites extends NoteWriteService {
  before: (() => Promise<void>) | undefined;
  after: (() => void) | undefined;
  override async applyPlannedEdit(...args: Parameters<NoteWriteService["applyPlannedEdit"]>): ReturnType<NoteWriteService["applyPlannedEdit"]> {
    await this.before?.();
    const out = await super.applyPlannedEdit(...args);
    this.after?.();
    return out;
  }
}

async function scene(o: { editLimit?: number; readLimit?: number; budgetMs?: number } = {}) {
  let onMerge: (() => Promise<void>) | null = null;
  const edit = new FixedWindowLimiter({ limit: o.editLimit ?? 1_000, windowMs: 60_000 });
  const contentRead = new FixedWindowLimiter({ limit: o.readLimit ?? 1_000, windowMs: 60_000 });
  const applying: ApplyingEdits = new Set();
  const ctx = await buildCollabTestApp({
    limiters: { edit, contentRead },
    chatApplyingEdits: applying,
    chatEditBudgetMs: o.budgetMs,
    editingTestHooks: {
      beforeMerge: async () => {
        const run = onMerge;
        onMerge = null;
        await run?.();
      },
    },
  });
  const { db } = ctx;
  const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
  const writes = new HookedWrites({ db, collab: ctx.collab, editing: testEditingRuntime, versions: ctx.collab.versions });

  const doc = async (noteId: string) => (await loadNoteDoc({ db, collab: ctx.collab }, noteId)).doc;
  const top = async (noteId: string) => topLevelFingerprints((await doc(noteId)).getXmlFragment(YDOC_FRAGMENT));
  const texts = async (noteId: string) => topLevelBlocks((await doc(noteId)).getXmlFragment(YDOC_FRAGMENT)).map(c => c.toString().replace(/<[^>]*>/g, ""));
  const state = async (noteId: string) => Buffer.from(Y.encodeStateAsUpdate(await doc(noteId))).toString("hex");

  const over = async (noteId: string, kind: "rewrite" | "delete", ids: string[], write: AnyPartialBlock[] = []): Promise<PlannedEdit> => {
    const now = await top(noteId);
    return { target: { kind, ids, fps: ids.map(id => now.fps[now.ids.indexOf(id)]!) }, blocks: write, leftOut: 0 };
  };
  const insert = (prevId: string | null, nextId: string | null, ...blocks: AnyPartialBlock[]): PlannedEdit => ({ target: { kind: "insert", prevId, nextId } satisfies EditTarget, blocks, leftOut: 0 });
  /** A change that isn't a suggestion's: by someone else, and leaving no edit record behind. */
  const change = async (noteId: string, planned: PlannedEdit) => {
    const out = await writes.applyPlannedEdit(ctx.app.log, { noteId, userId: alice.id, agentLabel: "AI-chat", edit: planned });
    if (!out.ok) throw new Error(`not written: ${JSON.stringify(out)}`);
    await db.delete(noteAiEdits).where(eq(noteAiEdits.id, out.result.editId));
  };
  const note = async (owner: { ownerId: string } | { groupId: string } = { ownerId: alice.id }, title = "Trip") => {
    const { id } = await seedNote(db, owner, { title });
    await change(id, insert(null, null, ...NOTE));
    return id;
  };

  const [conversation] = await db.insert(aiConversations).values({ userId: alice.id }).returning();
  let seq = 0;
  const message = async () => {
    const [row] = await db.insert(aiMessages).values({ conversationId: conversation!.id, seq: ++seq, role: "assistant", text: "Done.", status: "complete", sourceNoteIds: [] }).returning();
    return row!.id;
  };
  /** Stores one answer's suggestions; returns the message and the ids, note by note. */
  const suggest = async (entries: Array<{ noteId: string; places: PlannedEdit[]; leftOut?: number; automatic?: boolean }>, held: ReadonlySet<string> = applying) => {
    const messageId = await message();
    const stored: NoteSuggestions[] = entries.map(e => ({
      noteId: e.noteId, places: e.places.map(p => ({ ...p, id: randomUUID() })), leftOut: e.leftOut ?? 0, automatic: e.automatic ?? false, reason: null,
    }));
    await db.transaction(tx => storeSuggestionsInTx(tx, { userId: alice.id, messageId, notes: stored, applying: held }));
    return { messageId, ids: stored.flatMap(n => n.places.map(p => p.id)) };
  };
  const row = async (id: string) => (await db.select().from(aiEditSuggestions).where(eq(aiEditSuggestions.id, id)))[0]!;
  const records = (noteId: string) => db.select().from(noteAiEdits).where(eq(noteAiEdits.noteId, noteId));
  const view = async (messageId: string, by: SeededUser = alice): Promise<ChatNoteEditsDto[]> => (await loadChatEdits(db, by.id, [messageId], applying)).get(messageId) ?? [];

  const call = async (method: "GET" | "POST", url: string, payload?: Record<string, unknown>, by: SeededUser = alice) =>
    ctx.app.inject({ method, url, cookies: await cookieOf(by.id), ...(payload ? { payload } : {}) });
  const act = async (action: "apply" | "drop" | "revert", ids: string[], by?: SeededUser): Promise<EditActionResult[]> => {
    const res = await call("POST", `/api/ai/edit-suggestions/${action}`, { ids }, by);
    if (res.statusCode !== 200) throw new Error(`${action}: ${res.statusCode} ${res.body}`);
    return res.json().results;
  };
  const list = async (noteId: string, by?: SeededUser): Promise<EditSuggestionDto[]> => {
    const res = await call("GET", `/api/notes/${noteId}/edit-suggestions`, undefined, by);
    if (res.statusCode !== 200) throw new Error(`list: ${res.statusCode} ${res.body}`);
    return res.json().suggestions;
  };

  const mcp = {
    db, config: testConfig, collab: ctx.collab, editing: testEditingRuntime, limiters: freshLimiters({ edit }) as Limiters, writes,
    collabHooks: noopCollabHooks, uploadsDir: ctx.uploadsDir, storageLockTimeoutMs: 5_000, versions: ctx.collab.versions,
  };
  const toolCtx = () => buildMcpToolCtx(ctx.app, mcp, publicUrlIssuer(testConfig.publicUrl), { log: ctx.app.log, userId: alice.id, userHandle: alice.handle, tokenId: null, authKind: "session", tokenScope: null });

  /** Stops the next write of the app just before it merges. */
  const holdNextWrite = () => {
    const held = gate();
    onMerge = held.wait;
    return held;
  };
  return { ctx, db, writes, alice, bob, applying, note, change, over, insert, suggest, row, records, view, call, act, list, top, texts, state, toolCtx, holdNextWrite };
}

const ok = (...ids: string[]) => ids.map(id => ({ id, ok: true }));
const no = (code: EditActionResult["code"], ...ids: string[]) => ids.map(id => ({ id, ok: false, code }));

describe("edit suggestion routes", () => {
  it("lists, applies and reverts the person's places; works while chat is off", async () => {
    const s = await scene();
    expect((await s.db.select().from(siteSettings))[0]?.aiChatEnabled ?? false).toBe(false);
    const noteId = await s.note();
    // Stored against document order.
    const { messageId, ids } = await s.suggest([{ noteId, places: [await s.over(noteId, "delete", ["p4"]), await s.over(noteId, "rewrite", ["p1"], [text("ONE")]), s.insert("p2", "p3", text("between"))] }]);
    const [del, rewrite, add] = ids as [string, string, string];
    const listed = await s.list(noteId);
    expect(listed.map(e => e.id)).toEqual([rewrite, add, del]);
    expect(listed[0]).toEqual({ id: rewrite, kind: "rewrite", baseIds: ["p1"], prevId: null, nextId: null, blocks: [text("ONE")], leftOut: 0, stale: false });
    expect(listed[1]).toMatchObject({ kind: "insert", baseIds: [], prevId: "p2", nextId: "p3" });
    expect((await s.view(messageId))[0]!.places.map(p => [p.state, p.blockId, p.canRevert])).toEqual([["pending", "p4", false], ["pending", "p1", false], ["pending", "p2", false]]);

    expect(await s.act("apply", ids)).toEqual(ok(...ids));
    expect(await s.texts(noteId)).toEqual(["ONE", "two", "between", "three"]);
    for (const id of ids) expect(await s.row(id)).toMatchObject({ state: "applied", blocks: [], reason: null });
    expect((await s.row(rewrite)).editId).not.toBeNull();
    expect((await s.records(noteId)).map(r => [r.agentLabel, r.tokenId])).toEqual([["AI-chat", null], ["AI-chat", null], ["AI-chat", null]]);
    expect(await s.list(noteId)).toEqual([]);
    const [shown] = await s.view(messageId);
    expect(shown!.note).toMatchObject({ id: noteId, title: "Trip", own: true, canEdit: true, groupName: null });
    expect(shown!.places.map(p => [p.state, p.canRevert])).toEqual([["applied", true], ["applied", true], ["applied", true]]);
    expect(shown!.places[1]!.blockId).toBe("p1");
    // The deleted block is gone, so the jump goes to where it was.
    expect(shown!.places[0]!.blockId).toBe("p3");
    expect(await s.act("apply", [add])).toEqual(no("already_decided", add));
    expect(await s.act("drop", [add])).toEqual(no("already_decided", add));

    expect(await s.act("revert", ids)).toEqual(ok(...ids));
    expect(await s.texts(noteId)).toEqual(TEXTS);
    expect((await s.view(messageId))[0]!.places.map(p => [p.state, p.canRevert])).toEqual([["reverted", false], ["reverted", false], ["reverted", false]]);
    expect(await s.act("revert", [add])).toEqual(no("already_decided", add));
  });

  it("reverts the last written first, whatever order the ids come in", async () => {
    const s = await scene();
    const noteId = await s.note();
    const { ids } = await s.suggest([{ noteId, places: [await s.over(noteId, "delete", ["p2"]), await s.over(noteId, "delete", ["p3"])] }]);
    expect(await s.act("apply", ids)).toEqual(ok(...ids));
    // Reverted first-written-first, the two would come back swapped.
    expect(await s.act("revert", ids)).toEqual(ok(...ids));
    expect(await s.texts(noteId)).toEqual(TEXTS);
  });

  it("drops a place; a dropped or waiting one has nothing to revert", async () => {
    const s = await scene();
    const noteId = await s.note();
    const { ids: [a, b] } = await s.suggest([{ noteId, places: [await s.over(noteId, "delete", ["p1"]), await s.over(noteId, "delete", ["p3"])] }]);
    expect(await s.act("revert", [a!])).toEqual(no("failed", a!));
    expect(await s.act("drop", [a!])).toEqual(ok(a!));
    expect(await s.row(a!)).toMatchObject({ state: "dropped", blocks: [] });
    expect((await s.list(noteId)).map(e => e.id)).toEqual([b]);
    expect(await s.act("apply", [a!, b!])).toEqual([...no("already_decided", a!), ...ok(b!)]);
    expect(await s.act("revert", [a!])).toEqual(no("already_decided", a!));
    expect(await s.texts(noteId)).toEqual(["one", "two", "four"]);
  });

  it("a changed place fails alone, and is listed as stale", async () => {
    const s = await scene();
    const noteId = await s.note();
    const { ids } = await s.suggest([{ noteId, places: [await s.over(noteId, "rewrite", ["p1"], [text("ONE")]), await s.over(noteId, "rewrite", ["p2"], [text("TWO")]), await s.over(noteId, "rewrite", ["p3"], [text("THREE")])] }]);
    await s.change(noteId, await s.over(noteId, "rewrite", ["p2"], [text("mine")]));
    expect((await s.list(noteId)).map(e => e.stale)).toEqual([false, true, false]);
    expect(await s.act("apply", ids)).toEqual([...ok(ids[0]!), ...no("changed", ids[1]!), ...ok(ids[2]!)]);
    expect(await s.texts(noteId)).toEqual(["ONE", "mine", "THREE", "four"]);
    expect(await s.row(ids[1]!)).toMatchObject({ state: "pending", reason: null });

    await s.change(noteId, await s.over(noteId, "rewrite", ["p1"], [text("edited again")]));
    expect(await s.act("revert", [ids[0]!, ids[2]!])).toEqual([...no("changed", ids[0]!), ...ok(ids[2]!)]);
  });

  it("someone else's ids, and ids of nothing, are not_found; their list never holds them", async () => {
    const s = await scene();
    const noteId = await s.note();
    await seedShare(s.db, noteId, s.bob.id, "editor");
    const { messageId, ids: [a, b] } = await s.suggest([{ noteId, places: [await s.over(noteId, "delete", ["p1"]), await s.over(noteId, "delete", ["p3"])] }]);
    expect(await s.act("apply", [b!])).toEqual(ok(b!));
    const unknown = randomUUID();
    const before = await s.state(noteId);
    for (const action of ["apply", "drop", "revert"] as const) {
      expect(await s.act(action, [a!, b!, unknown, "nonsense"], s.bob)).toEqual(no("not_found", a!, b!, unknown, "nonsense"));
    }
    expect(await s.state(noteId)).toBe(before);
    expect((await s.row(a!)).state).toBe("pending");
    expect(await s.list(noteId, s.bob)).toEqual([]);
    expect(await s.view(messageId, s.bob)).toEqual([]);

    const stranger = await seedUser(s.db);
    const res = await s.call("GET", `/api/notes/${noteId}/edit-suggestions`, undefined, stranger);
    expect([res.statusCode, res.json().error.code]).toEqual([404, "not_found"]);
    expect((await s.call("GET", "/api/notes/nonsense/edit-suggestions")).statusCode).toBe(404);
  });

  it("asks for a session and a well-formed body", async () => {
    const s = await scene();
    expect((await s.ctx.app.inject({ method: "POST", url: "/api/ai/edit-suggestions/apply", payload: { ids: [randomUUID()] } })).statusCode).toBe(401);
    for (const body of [{}, { ids: [] }, { ids: Array.from({ length: 41 }, () => randomUUID()) }, { ids: [randomUUID()], extra: true }]) {
      expect((await s.call("POST", "/api/ai/edit-suggestions/apply", body)).statusCode, JSON.stringify(body).slice(0, 60)).toBe(400);
    }
  });

  it("a viewer, a note in the trash and a lost permission are forbidden; a note that can't be read gives nothing away", async () => {
    const s = await scene();
    const g = await seedGroup(s.db, "Team", [{ userId: s.bob.id, role: "admin" }, { userId: s.alice.id, role: "member" }]);
    const noteId = await s.note({ groupId: g.id });
    const { messageId, ids: [a, b] } = await s.suggest([{ noteId, places: [await s.over(noteId, "delete", ["p1"]), await s.over(noteId, "delete", ["p3"])] }]);
    expect(await s.act("apply", [b!])).toEqual(ok(b!));

    await setMemberRole(s.db, g.id, s.alice.id, await seedRole(s.db, g.id, "Reader", { canRead: true }));
    expect(await s.act("apply", [a!])).toEqual(no("forbidden", a!));
    expect(await s.act("revert", [b!])).toEqual(no("forbidden", b!));
    expect((await s.list(noteId)).map(e => e.id)).toEqual([a]);
    let [shown] = await s.view(messageId);
    expect(shown!.note).toMatchObject({ canEdit: false, own: false, groupName: "Team" });
    expect(shown!.places.map(p => p.canRevert)).toEqual([false, false]);

    await setMemberRole(s.db, g.id, s.alice.id, await seedRole(s.db, g.id, "Nobody", {}));
    [shown] = await s.view(messageId);
    expect(shown!.note).toBeUndefined();
    expect(shown!.places.map(p => [p.state, p.blockId, p.canRevert])).toEqual([["pending", null, false], ["applied", null, false]]);
    expect((await s.call("GET", `/api/notes/${noteId}/edit-suggestions`)).statusCode).toBe(404);
    expect(await s.act("apply", [a!])).toEqual(no("forbidden", a!));

    await setMemberRole(s.db, g.id, s.alice.id, g.memberRoleId);
    await s.db.update(notes).set({ deletedAt: new Date() }).where(eq(notes.id, noteId));
    expect(await s.act("apply", [a!])).toEqual(no("forbidden", a!));
    expect((await s.view(messageId))[0]!.note).toBeUndefined();
    await s.db.update(notes).set({ deletedAt: null }).where(eq(notes.id, noteId));
    expect(await s.act("apply", [a!])).toEqual(ok(a!));
  });

  it("while a place is being written it is marked, unlisted and busy, and written once", async () => {
    const s = await scene();
    await seedShare(s.db, await s.note(), s.bob.id, "editor");
    const noteId = await s.note();
    const { messageId, ids: [a, b] } = await s.suggest([{ noteId, places: [await s.over(noteId, "rewrite", ["p1"], [text("ONE")]), await s.over(noteId, "delete", ["p3"])] }]);

    const held = s.holdNextWrite();
    const first = s.act("apply", [a!]);
    await held.reached;
    expect(await s.act("apply", [a!])).toEqual(no("busy", a!));
    expect(await s.act("drop", [a!])).toEqual(no("busy", a!));
    expect(await s.act("revert", [a!])).toEqual(no("busy", a!));
    // Not busy to anyone else: that would say the id exists.
    expect(await s.act("apply", [a!], s.bob)).toEqual(no("not_found", a!));
    expect((await s.list(noteId)).map(e => e.id)).toEqual([b]);
    expect((await s.view(messageId))[0]!.applying).toBe(true);
    held.open();
    expect(await first).toEqual(ok(a!));
    expect((await s.view(messageId))[0]!.applying).toBeUndefined();
    expect(s.applying.size).toBe(0);
    expect((await s.texts(noteId))[0]).toBe("ONE");
    expect(await s.records(noteId)).toHaveLength(1);
  });

  it("a newer suggestion drops the older ones over the same place, of this person only", async () => {
    const s = await scene();
    const noteId = await s.note();
    const { ids: old } = await s.suggest([{ noteId, places: [
      await s.over(noteId, "rewrite", ["p1", "p2"], [text("both")]), await s.over(noteId, "delete", ["p4"]), s.insert("p2", "p3", text("a")), s.insert(null, "p1", text("start")),
    ] }]);
    const { ids: fresh } = await s.suggest([{ noteId, places: [await s.over(noteId, "rewrite", ["p2"], [text("TWO")]), s.insert("p2", "p3", text("b"))] }]);
    expect(await Promise.all(old.map(async id => (await s.row(id)).state))).toEqual(["dropped", "pending", "dropped", "pending"]);
    expect((await s.row(old[0]!)).blocks).toEqual([]);
    expect(await Promise.all(fresh.map(async id => (await s.row(id)).state))).toEqual(["pending", "pending"]);
    await s.suggest([{ noteId, places: [s.insert(null, "p1", text("start again"))] }]);
    expect((await s.row(old[3]!)).state).toBe("dropped");
    expect((await s.row(fresh[1]!)).state).toBe("pending");
  });

  it("a newer suggestion leaves a place that is being written, which stays revertable", async () => {
    const s = await scene();
    const noteId = await s.note();
    const { messageId, ids: [a] } = await s.suggest([{ noteId, places: [await s.over(noteId, "rewrite", ["p1"], [text("ONE")])] }]);
    const held = s.holdNextWrite();
    const applied = s.act("apply", [a!]);
    await held.reached;
    await s.suggest([{ noteId, places: [await s.over(noteId, "delete", ["p1"])] }]);
    expect((await s.row(a!)).state).toBe("pending");
    held.open();
    expect(await applied).toEqual(ok(a!));
    expect((await s.view(messageId))[0]!.places[0]).toMatchObject({ state: "applied", canRevert: true });
    expect(await s.act("revert", [a!])).toEqual(ok(a!));
    expect(await s.texts(noteId)).toEqual(TEXTS);
  });

  it("a row dropped while its place is being written still ends up applied", async () => {
    const s = await scene();
    const noteId = await s.note();
    const { ids: [a] } = await s.suggest([{ noteId, places: [await s.over(noteId, "rewrite", ["p1"], [text("ONE")])] }]);
    const held = s.holdNextWrite();
    const applied = s.act("apply", [a!]);
    await held.reached;
    await s.db.update(aiEditSuggestions).set({ state: "dropped", blocks: [] }).where(eq(aiEditSuggestions.id, a!));
    held.open();
    expect(await applied).toEqual(ok(a!));
    expect(await s.row(a!)).toMatchObject({ state: "applied" });
    expect((await s.row(a!)).editId).not.toBeNull();
  });

  it("a revert from the note's edit history shows in the answer; a trimmed record can't be reverted", async () => {
    const s = await scene();
    const noteId = await s.note();
    const { messageId, ids: [a, b] } = await s.suggest([{ noteId, places: [await s.over(noteId, "rewrite", ["p1"], [text("ONE")]), await s.over(noteId, "rewrite", ["p3"], [text("THREE")])] }]);
    expect(await s.act("apply", [a!, b!])).toEqual(ok(a!, b!));
    expect((await s.call("POST", `/api/notes/${noteId}/edits/${(await s.row(a!)).editId}/revert`)).statusCode).toBe(201);
    await s.db.delete(noteAiEdits).where(eq(noteAiEdits.id, (await s.row(b!)).editId!));
    expect((await s.view(messageId))[0]!.places.map(p => [p.state, p.canRevert])).toEqual([["reverted", false], ["applied", false]]);
    expect(await s.act("revert", [a!, b!])).toEqual([...no("already_decided", a!), ...no("failed", b!)]);
  });

  it("charges one write per note, all or none", async () => {
    const s = await scene({ editLimit: 2 });
    const first = await s.note();
    const second = await s.note();
    const { ids: [a, b] } = await s.suggest([{ noteId: first, places: [await s.over(first, "delete", ["p1"]), await s.over(first, "delete", ["p3"])] }]);
    const { ids: [c] } = await s.suggest([{ noteId: second, places: [await s.over(second, "delete", ["p1"])] }]);
    expect(await s.act("apply", [a!])).toEqual(ok(a!));
    // One write is left and the request is over two notes.
    const res = await s.call("POST", "/api/ai/edit-suggestions/apply", { ids: [b, c] });
    expect([res.statusCode, res.json().error.code]).toEqual([429, "too_many_requests"]);
    expect([(await s.row(b!)).state, (await s.row(c!)).state]).toEqual(["pending", "pending"]);
    expect(await s.texts(second)).toEqual(TEXTS);
    expect(await s.act("apply", [b!])).toEqual(ok(b!));
    for (const action of ["drop", "revert"]) expect((await s.call("POST", `/api/ai/edit-suggestions/${action}`, { ids: [c] })).statusCode, action).toBe(429);
    expect((await s.row(c!)).state).toBe("pending");
  });

  it("out of time, a request answers only the places it began; sending the rest again gets through them all", async () => {
    const s = await scene({ budgetMs: 0 });
    const noteId = await s.note();
    const places = [await s.over(noteId, "delete", ["p2"]), await s.over(noteId, "delete", ["p3"]), await s.over(noteId, "rewrite", ["p4"], [text("FOUR")])];
    const { ids } = await s.suggest([{ noteId, places }]);

    const sendUntilDone = async (action: "apply" | "revert") => {
      const rounds: EditActionResult[][] = [];
      let left = ids;
      while (left.length > 0 && rounds.length < ids.length + 1) {
        const results = await s.act(action, left);
        rounds.push(results);
        expect(s.applying.size).toBe(0);
        left = left.filter(id => !results.some(r => r.id === id));
      }
      return rounds;
    };

    expect(await sendUntilDone("apply")).toEqual(ids.map(id => ok(id)));
    expect(await s.texts(noteId)).toEqual(["one", "FOUR"]);
    expect(await s.records(noteId)).toHaveLength(3);
    // The last written comes first, so what is left to send again was written before it.
    expect(await sendUntilDone("revert")).toEqual([...ids].reverse().map(id => ok(id)));
    expect(await s.texts(noteId)).toEqual(TEXTS);
    expect(await s.records(noteId)).toHaveLength(6);
  });

  it("charges a content read for the list, not for a note that can't be read", async () => {
    const s = await scene({ readLimit: 1 });
    const noteId = await s.note();
    expect((await s.call("GET", `/api/notes/${noteId}/edit-suggestions`, undefined, s.bob)).statusCode).toBe(404);
    expect((await s.call("GET", `/api/notes/${noteId}/edit-suggestions`, undefined, s.bob)).statusCode).toBe(404);
    expect(await s.list(noteId)).toEqual([]);
    const res = await s.call("GET", `/api/notes/${noteId}/edit-suggestions`);
    expect([res.statusCode, res.json().error.code]).toEqual([429, "too_many_requests"]);
  });

  it("reads the note's fingerprints once for all its places", async () => {
    const s = await scene();
    const noteId = await s.note();
    await s.suggest([{ noteId, places: [await s.over(noteId, "delete", ["p1"]), await s.over(noteId, "delete", ["p3"]), s.insert("p4", null, text("end"))] }]);
    fingerprintPasses.n = 0;
    expect(await s.list(noteId)).toHaveLength(3);
    expect(fingerprintPasses.n).toBe(1);
  });

  it("two notes in one answer: numbered through, what was left out of no place counted once, and two writes to charge", async () => {
    const s = await scene({ editLimit: 2 });
    const first = await s.note(undefined, "First");
    const second = await s.note(undefined, "Second");
    const partly: PlannedEdit = { ...(await s.over(second, "delete", ["p1"])), leftOut: 1 };
    const { messageId, ids } = await s.suggest([
      { noteId: first, places: [await s.over(first, "delete", ["p1"]), await s.over(first, "delete", ["p3"])] },
      { noteId: second, places: [partly, await s.over(second, "delete", ["p3"])], leftOut: 3 },
    ]);
    expect(await Promise.all(ids.map(async id => (await s.row(id)).ord))).toEqual([0, 1, 2, 3]);
    expect(await Promise.all(ids.map(async id => (await s.row(id)).leftOut))).toEqual([0, 0, 3, 0]);
    expect((await s.view(messageId)).map(n => [n.note!.title, n.leftOut, n.places.map(p => p.id)])).toEqual([["First", 0, ids.slice(0, 2)], ["Second", 3, ids.slice(2)]]);
    expect(await s.act("apply", ids)).toEqual(ok(...ids));
    // Both of the window's writes are used up.
    expect((await s.call("POST", "/api/ai/edit-suggestions/revert", { ids })).statusCode).toBe(429);
  });

  it("written at once by the caller: held until all are done, a failure is the reason, an abort leaves the rest", async () => {
    const s = await scene();
    const noteId = await s.note();
    const places = [
      await s.over(noteId, "rewrite", ["p1"], [text("ONE")]), await s.over(noteId, "rewrite", ["p2"], [text("TWO")]),
      await s.over(noteId, "rewrite", ["p3"], [text("THREE")]), await s.over(noteId, "delete", ["p4"]),
    ];
    const { messageId, ids } = await s.suggest([{ noteId, places, automatic: true }]);
    await s.change(noteId, await s.over(noteId, "rewrite", ["p1"], [text("mine")]));
    for (const id of ids) s.applying.add(id);
    const stop = new AbortController();
    let calls = 0;
    s.writes.before = async () => {
      calls++;
      // Every id is still held, the ones already done with included.
      expect(await s.list(noteId)).toEqual([]);
      expect((await s.view(messageId))[0]).toMatchObject({ applying: true, automatic: true });
      if (calls === 2) throw new Error("boom");
    };
    s.writes.after = () => {
      if (calls === 3) stop.abort();
    };
    const results = await applySuggestions({ db: s.db, applying: s.applying }, { ctx: s.toolCtx(), ids, automatic: true, signal: stop.signal, budgetMs: 0 });
    expect(results).toEqual([...no("changed", ids[0]!), ...no("failed", ids[1]!), ...ok(ids[2]!)]);
    expect(s.applying.size).toBe(0);
    expect(await Promise.all(ids.map(async id => [(await s.row(id)).state, (await s.row(id)).reason]))).toEqual([
      ["pending", "changed"], ["pending", "failed"], ["applied", null], ["pending", null],
    ]);
    expect((await s.view(messageId))[0]).toMatchObject({ automatic: true, reason: "changed" });
    expect(await s.texts(noteId)).toEqual(["mine", "two", "THREE", "four"]);
  });

  it("someone else's id in a request doesn't keep its owner from deciding it", async () => {
    const s = await scene();
    const noteId = await s.note();
    const { ids: [a, b] } = await s.suggest([{ noteId, places: [await s.over(noteId, "delete", ["p1"]), await s.over(noteId, "delete", ["p3"])] }]);
    const other = await s.note({ ownerId: s.bob.id });
    await s.db.update(aiEditSuggestions).set({ userId: s.bob.id, noteId: other }).where(eq(aiEditSuggestions.id, b!));
    const held = s.holdNextWrite();
    const theirs = s.act("apply", [b!, a!], s.bob);
    await held.reached;
    expect(await s.act("drop", [a!])).toEqual(ok(a!));
    held.open();
    expect(await theirs).toEqual([...ok(b!), ...no("not_found", a!)]);
  });

  it("a newer suggestion leaves someone else's and decided ones alone; a note deleted for good costs only its own places", async () => {
    const s = await scene();
    const noteId = await s.note();
    const { ids: [theirs, decided] } = await s.suggest([{ noteId, places: [await s.over(noteId, "delete", ["p2"]), await s.over(noteId, "rewrite", ["p1"], [text("ONE")])] }]);
    await s.db.update(aiEditSuggestions).set({ userId: s.bob.id }).where(eq(aiEditSuggestions.id, theirs!));
    expect(await s.act("apply", [decided!])).toEqual(ok(decided!));
    const { messageId, ids } = await s.suggest([
      { noteId: randomUUID(), places: [s.insert(null, null, text("lost"))] },
      { noteId, places: [await s.over(noteId, "delete", ["p1"]), await s.over(noteId, "delete", ["p2"])] },
    ]);
    expect((await s.row(theirs!)).state).toBe("pending");
    expect((await s.row(decided!)).state).toBe("applied");
    expect((await s.view(messageId)).map(n => n.places.map(p => p.id))).toEqual([ids.slice(1)]);
  });
});
