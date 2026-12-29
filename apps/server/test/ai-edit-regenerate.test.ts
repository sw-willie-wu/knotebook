/** #779: asking for another suggestion for one place. */
import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import { asc, eq } from "drizzle-orm";
import * as Y from "yjs";
import { YDOC_FRAGMENT, topLevelBlocks, type EditSuggestionDto } from "@knotebook/shared";
import type { ApplyingEdits } from "../src/ai/edits/service.js";
import { storeSuggestionsInTx } from "../src/ai/edits/tx/suggestions.js";
import { loadChatEdits } from "../src/ai/edits/view.js";
import type { AnyPartialBlock, PlannedEdit } from "../src/ai/edits/types.js";
import { aiConversations, aiEditSuggestions, aiMessages, aiProviders, noteAiEdits, siteSettings } from "../src/db/schema.js";
import type { Limiters } from "../src/http/limiters.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { topLevelFingerprints } from "../src/notes/editing/fingerprint.js";
import { loadNoteDoc } from "../src/notes/editing/read.js";
import { NoteWriteService } from "../src/notes/editing/write-service.js";
import { chatApp, parseChatSse, until, type ChatModel } from "./ai-chat-helpers.js";
import { cookieOf, seedGroup, seedNote, seedRole, seedShare, seedUser, setMemberRole, type SeededUser } from "./group-helpers.js";
import { testEditingRuntime } from "./helpers.js";
import { c, textReply, writeSse } from "./unit/chat-upstream-fake.js";

const P = (id: string, content: string): AnyPartialBlock => ({ id, type: "paragraph", content });
const text = (content: string): AnyPartialBlock => ({ type: "paragraph", content });
const NOTE = [P("p1", "one"), P("p2", "two"), P("p3", "three"), P("p4", "four")];
const QUESTION = "Make the second part shorter";

const reply = (answer: string): ChatModel => (_b, res) => writeSse(res, textReply(answer));

async function scene(o: { limiters?: Partial<Limiters> } = {}) {
  const applying: ApplyingEdits = new Set();
  const logs: string[] = [];
  const chat = await chatApp({ ...(o.limiters ? { limiters: o.limiters } : {}), app: { chatApplyingEdits: applying, logger: { level: "info", stream: { write: (line: string) => void logs.push(line) } } } });
  const { db, collab } = chat.ctx;
  const [alice, bob] = await Promise.all([seedUser(db), seedUser(db)]);
  const writes = new NoteWriteService({ db, collab, editing: testEditingRuntime, versions: collab.versions });

  const doc = async (noteId: string) => (await loadNoteDoc({ db, collab }, noteId)).doc;
  const top = async (noteId: string) => topLevelFingerprints((await doc(noteId)).getXmlFragment(YDOC_FRAGMENT));
  const texts = async (noteId: string) => topLevelBlocks((await doc(noteId)).getXmlFragment(YDOC_FRAGMENT)).map(b => b.toString().replace(/<[^>]*>/g, ""));
  const state = async (noteId: string) => Buffer.from(Y.encodeStateAsUpdate(await doc(noteId))).toString("hex");

  const over = async (noteId: string, kind: "rewrite" | "delete", ids: string[], write: AnyPartialBlock[] = []): Promise<PlannedEdit> => {
    const now = await top(noteId);
    return { target: { kind, ids, fps: ids.map(id => now.fps[now.ids.indexOf(id)]!) }, blocks: write, leftOut: 0 };
  };
  const insert = (prevId: string | null, nextId: string | null, ...blocks: AnyPartialBlock[]): PlannedEdit => ({ target: { kind: "insert", prevId, nextId }, blocks, leftOut: 0 });
  /** A change by someone else. */
  const change = async (noteId: string, planned: PlannedEdit) => {
    const out = await writes.applyPlannedEdit(chat.ctx.app.log, { noteId, userId: alice.id, agentLabel: "AI-chat", edit: planned });
    if (!out.ok) throw new Error(`not written: ${JSON.stringify(out)}`);
    await db.delete(noteAiEdits).where(eq(noteAiEdits.id, out.result.editId));
  };
  const note = async (owner: { ownerId: string } | { groupId: string } = { ownerId: alice.id }, blocks: AnyPartialBlock[] = NOTE, title = "Trip") => {
    const { id } = await seedNote(db, owner, { title });
    await change(id, insert(null, null, ...blocks));
    return id;
  };

  const [conversation] = await db.insert(aiConversations).values({ userId: alice.id }).returning();
  const said = (seq: number, role: "user" | "assistant", words: string) =>
    db.insert(aiMessages).values({ conversationId: conversation!.id, seq, role, text: words, status: "complete", sourceNoteIds: [] }).returning();
  await said(1, "user", "An older question");
  await said(2, "assistant", "An older answer");
  await said(3, "user", QUESTION);
  const [answer] = await said(4, "assistant", "Here is a change.");
  await said(5, "user", "A later question");

  const suggest = async (noteId: string, ...places: PlannedEdit[]) => {
    const stored = places.map(p => ({ ...p, id: randomUUID() }));
    await db.transaction(tx => storeSuggestionsInTx(tx, { userId: alice.id, messageId: answer!.id, notes: [{ noteId, places: stored, leftOut: 0, automatic: true, reason: "failed" }], applying }));
    return stored.map(p => p.id);
  };
  const row = async (id: string) => (await db.select().from(aiEditSuggestions).where(eq(aiEditSuggestions.id, id)))[0]!;

  const regenerate = async (id: string, by: SeededUser = alice) => {
    const res = await chat.ctx.app.inject({ method: "POST", url: `/api/ai/edit-suggestions/${id}/regenerate`, cookies: await cookieOf(by.id) });
    const events = res.statusCode === 200 ? parseChatSse(res.body) : [];
    return {
      res,
      events,
      status: res.statusCode,
      code: res.statusCode === 200 ? (events.find(e => e.event === "error")?.data.code as string | undefined) : (res.json().error.code as string),
      suggestion: events.find(e => e.event === "done")?.data.suggestion as EditSuggestionDto | undefined,
    };
  };
  const act = async (action: "apply" | "drop", ids: string[]) =>
    (await chat.ctx.app.inject({ method: "POST", url: `/api/ai/edit-suggestions/${action}`, cookies: await cookieOf(alice.id), payload: { ids } })).json().results;
  /** Over a real socket, so the test can close the connection. */
  const open = async (id: string) => {
    const ac = new AbortController();
    const cookie = Object.entries(await cookieOf(alice.id)).map(([k, v]) => `${k}=${encodeURIComponent(v)}`).join("; ");
    const res = await fetch(`${chat.ctx.baseUrl}/api/ai/edit-suggestions/${id}/regenerate`, { method: "POST", headers: { cookie }, signal: ac.signal });
    void res.text().catch(() => undefined);
    return { status: res.status, close: () => ac.abort() };
  };
  const list = async (noteId: string): Promise<string[]> =>
    (await chat.ctx.app.inject({ method: "GET", url: `/api/notes/${noteId}/edit-suggestions`, cookies: await cookieOf(alice.id) })).json().suggestions.map((e: EditSuggestionDto) => e.id);
  const inChat = async () => (await loadChatEdits(db, alice.id, [answer!.id], applying)).get(answer!.id)!;
  /** The model sends the start of an answer and stays silent until `finish`. */
  const holdModel = () => {
    let held: Parameters<ChatModel>[1] | undefined;
    const seen = {
      started: false,
      closed: false,
      finish: () => void held!.end(`data: ${JSON.stringify(c({ content: "done" }, "stop"))}\n\ndata: [DONE]\n\n`),
    };
    chat.setModel((_b, res) => {
      held = res;
      res.on("close", () => (seen.closed = true));
      writeSse(res, [c({ content: "half " })], { done: false, keepOpen: true });
      seen.started = true;
    });
    return seen;
  };
  const prompt = () => chat.up.requests.at(-1)!.messages.map(m => m.content as string);

  return { chat, db, alice, bob, applying, logs, conversation: conversation!, note, change, over, insert, suggest, row, regenerate, act, list, inChat, open, holdModel, prompt, doc, texts, state };
}

describe("regenerating a suggested change", () => {
  it("replaces the suggestion, keeps the note as it is, and waits to be applied", async () => {
    const s = await scene();
    const noteId = await s.note();
    const [id] = await s.suggest(noteId, await s.over(noteId, "rewrite", ["p2"], [text("TWO")]));
    const before = await s.state(noteId);
    s.chat.setModel((_b, res) => writeSse(res, [c({ content: "second " }), c({ content: "try" }, "stop")]));

    const r = await s.regenerate(id!);
    expect(r.events.map(e => e.event)).toEqual(["delta", "delta", "done"]);
    expect(r.events.slice(0, 2).map(e => e.data.text)).toEqual(["second ", "try"]);
    expect(r.suggestion).toMatchObject({ id, kind: "rewrite", baseIds: ["p2"], prevId: null, nextId: null, leftOut: 0, stale: false });
    expect(r.suggestion!.blocks).toMatchObject([{ type: "paragraph", content: [{ type: "text", text: "second try" }] }]);
    expect(await s.row(id!)).toMatchObject({ state: "pending", kind: "rewrite", baseIds: ["p2"], reason: null, blocks: r.suggestion!.blocks });
    expect(await s.state(noteId)).toBe(before);

    const request = s.chat.up.requests.at(-1)!;
    expect(request.tools).toBeUndefined();
    const [system, user] = s.prompt();
    expect(system).toContain("takes the place of the whole passage");
    expect(user).toBe(`The user's request:\n<request>\n${QUESTION}\n</request>\n\nThe passage as it is now:\n<passage>\ntwo\n</passage>\n\nThe earlier suggestion:\n<suggestion>\nTWO\n</suggestion>`);

    expect(await s.act("apply", [id!])).toEqual([{ id, ok: true }]);
    expect(await s.texts(noteId)).toEqual(["one", "second try", "three", "four"]);
  });

  it("works from the text as it is now, also when part of it is gone", async () => {
    const s = await scene();
    const noteId = await s.note();
    const [id] = await s.suggest(noteId, await s.over(noteId, "rewrite", ["p2", "p3"], [text("both")]));
    await s.change(noteId, await s.over(noteId, "rewrite", ["p2"], [text("two, edited")]));
    s.chat.setModel(reply("new"));
    const changed = await s.regenerate(id!);
    expect(changed.suggestion).toMatchObject({ baseIds: ["p2", "p3"], stale: false });
    expect(s.prompt()[1]).toContain("<passage>\ntwo, edited\n\nthree\n</passage>");

    await s.change(noteId, await s.over(noteId, "delete", ["p2"]));
    const partly = await s.regenerate(id!);
    expect(partly.suggestion).toMatchObject({ baseIds: ["p3"] });
    expect(await s.act("apply", [id!])).toEqual([{ id, ok: true }]);
    expect(await s.texts(noteId)).toEqual(["one", "new", "four"]);
  });

  it("answers gone, without asking the model, when nothing of the place is left", async () => {
    const s = await scene();
    const noteId = await s.note();
    const [id] = await s.suggest(noteId, await s.over(noteId, "rewrite", ["p2"], [text("TWO")]));
    await s.change(noteId, await s.over(noteId, "delete", ["p2"]));
    const before = await s.row(id!);
    const asked = s.chat.up.requests.length;
    const r = await s.regenerate(id!);
    expect([r.status, r.code]).toEqual([409, "gone"]);
    expect(s.chat.up.requests.length).toBe(asked);
    expect(await s.row(id!)).toEqual(before);
    expect((await s.regenerate(id!)).code).toBe("gone");
  });

  it("an empty answer deletes a passage, and a deletion can become a rewrite", async () => {
    const s = await scene();
    const noteId = await s.note();
    const [id] = await s.suggest(noteId, await s.over(noteId, "rewrite", ["p2"], [text("TWO")]));
    s.chat.setModel((_b, res) => writeSse(res, [c({}, "stop")]));
    expect((await s.regenerate(id!)).suggestion).toMatchObject({ kind: "delete", blocks: [], baseIds: ["p2"] });
    expect(await s.row(id!)).toMatchObject({ kind: "delete", blocks: [] });

    s.chat.setModel(reply("back"));
    expect((await s.regenerate(id!)).suggestion).toMatchObject({ kind: "rewrite", baseIds: ["p2"] });
    expect(s.prompt()[1]).toContain("The earlier suggestion was to delete the passage.");
  });

  it("an insert stays an insert, between the blocks that are there now, and can't be empty", async () => {
    const s = await scene();
    const noteId = await s.note();
    const [id] = await s.suggest(noteId, s.insert("p2", "p3", text("between")));
    await s.change(noteId, await s.over(noteId, "delete", ["p3"]));
    s.chat.setModel(reply("in between"));
    const r = await s.regenerate(id!);
    expect(r.suggestion).toMatchObject({ kind: "insert", baseIds: [], prevId: "p2", nextId: "p4", stale: false });
    const [system, user] = s.prompt();
    expect(system).toContain("new text put at one place");
    expect(user).not.toContain("<passage>");

    const before = await s.row(id!);
    s.chat.setModel((_b, res) => writeSse(res, [c({}, "stop")]));
    expect((await s.regenerate(id!)).code).toBe("empty_result");
    expect(await s.row(id!)).toEqual(before);
  });

  it("leaves the suggestion alone when the place changes while the model answers", async () => {
    const s = await scene();
    const noteId = await s.note();
    const [id] = await s.suggest(noteId, await s.over(noteId, "rewrite", ["p2"], [text("TWO")]));
    const before = await s.row(id!);
    s.chat.setModel((_b, res) => {
      void s.over(noteId, "rewrite", ["p2"], [text("mine")]).then(e => s.change(noteId, e)).then(() => writeSse(res, textReply("theirs")));
    });
    const r = await s.regenerate(id!);
    expect(r.code).toBe("changed");
    expect(r.suggestion).toBeUndefined();
    expect(await s.row(id!)).toEqual(before);
  });

  it("still reads as waiting while it runs, but can't be applied, dropped or regenerated; stopping ends the upstream call and writes nothing", async () => {
    const s = await scene();
    const noteId = await s.note();
    const [id] = await s.suggest(noteId, await s.over(noteId, "rewrite", ["p2"], [text("TWO")]));
    const before = await s.row(id!);
    const held = s.holdModel();
    const stream = await s.open(id!);
    await until("the model is asked", () => held.started);

    expect(await s.list(noteId)).toEqual([id]);
    expect(await s.inChat()).toMatchObject([{ places: [{ id, state: "pending" }] }]);
    expect((await s.inChat())[0]!.applying).toBeUndefined();
    expect(await s.act("apply", [id!])).toEqual([{ id, ok: false, code: "busy" }]);
    expect(await s.act("drop", [id!])).toEqual([{ id, ok: false, code: "busy" }]);
    const second = await s.regenerate(id!);
    expect([second.status, second.code]).toEqual([409, "busy"]);
    expect((await s.regenerate(id!, s.bob)).code).toBe("not_found");

    stream.close();
    await until("the upstream call is closed", () => held.closed);
    expect(await s.act("drop", [id!])).toEqual([{ id, ok: true }]);
    expect(await s.row(id!)).toMatchObject({ state: "dropped", kind: before.kind });
  });

  it("is refused for a place being applied", async () => {
    const s = await scene();
    const noteId = await s.note();
    const [id] = await s.suggest(noteId, await s.over(noteId, "delete", ["p2"]));
    s.applying.add(id!);
    const r = await s.regenerate(id!);
    expect([r.status, r.code]).toEqual([409, "busy"]);
    s.applying.delete(id!);
  });

  it("writes nothing over a place a newer answer replaced meanwhile", async () => {
    const s = await scene();
    const noteId = await s.note();
    const [id] = await s.suggest(noteId, await s.over(noteId, "rewrite", ["p2"], [text("TWO")]));
    const held = s.holdModel();
    const running = s.regenerate(id!);
    await until("the model is asked", () => held.started);
    const [newer] = await s.suggest(noteId, await s.over(noteId, "rewrite", ["p2"], [text("newer")]));
    held.finish();
    expect((await running).code).toBe("already_decided");
    expect(await s.row(id!)).toMatchObject({ state: "dropped", blocks: [] });
    expect(await s.list(noteId)).toEqual([newer]);
  });

  it("takes off a fence around the whole answer, but not the one of a code block", async () => {
    const s = await scene();
    const code: AnyPartialBlock = { id: "k1", type: "codeBlock", content: "let a = 1;" };
    const noteId = await s.note(undefined, [code, P("p2", "two")]);
    const [block, paragraph] = await s.suggest(noteId, await s.over(noteId, "rewrite", ["k1"], [code]), await s.over(noteId, "rewrite", ["p2"], [text("TWO")]));
    s.chat.setModel(reply("```markdown\nshorter\n```"));
    expect((await s.regenerate(paragraph!)).suggestion!.blocks).toMatchObject([{ type: "paragraph" }]);
    s.chat.setModel(reply("```\nlet b = 2;\n```"));
    expect((await s.regenerate(block!)).suggestion!.blocks).toMatchObject([{ type: "codeBlock" }]);
  });

  it("refuses a passage longer than one question may read", async () => {
    const s = await scene();
    const noteId = await s.note(undefined, [P("p1", "a".repeat(17_000))]);
    const [id] = await s.suggest(noteId, await s.over(noteId, "delete", ["p1"]));
    expect((await s.chat.call(s.chat.admin, "PATCH", "/api/admin/limits", { set: { aiChatToolResultChars: 16_000 } })).statusCode).toBe(200);
    const asked = s.chat.up.requests.length;
    const r = await s.regenerate(id!);
    expect([r.status, r.code]).toEqual([413, "content_too_large"]);
    expect(s.chat.up.requests.length).toBe(asked);
  });

  it.each<[string, ChatModel]>([
    ["cut by the length limit", (_b, res) => writeSse(res, [c({ content: "half" }, "length")])],
    ["empty and cut by the length limit", (_b, res) => writeSse(res, [c({}, "length")])],
    ["empty without a finish reason", (_b, res) => writeSse(res, [c({ reasoning_content: "hm" })])],
    ["a tool call and no text", (_b, res) => writeSse(res, [c({ tool_calls: [{ index: 0, id: "x", type: "function", function: { name: "edit_notes", arguments: "{}" } }] }, "stop")])],
    ["longer than a step's text may be", (_b, res) => writeSse(res, textReply("a".repeat(40_001)))],
    ["an error from the provider", (_b, res) => void res.writeHead(500).end("SECRET-UPSTREAM-BODY")],
  ])("keeps the suggestion when the answer is %s", async (_name, model) => {
    const s = await scene();
    const noteId = await s.note();
    const [id] = await s.suggest(noteId, await s.over(noteId, "rewrite", ["p2"], [text("TWO-SECRET")]));
    const before = await s.row(id!);
    s.chat.setModel(model);
    const r = await s.regenerate(id!);
    expect(r.code).toBe("upstream_error");
    expect(r.suggestion).toBeUndefined();
    expect(await s.row(id!)).toEqual(before);
    expect(await s.act("drop", [id!])).toEqual([{ id, ok: true }]);
    const logged = s.logs.join("");
    expect(logged).toContain("AI chat change could not be generated again");
    for (const secret of ["SECRET-UPSTREAM-BODY", "TWO-SECRET", QUESTION]) expect(logged).not.toContain(secret);
  });

  it("refuses before asking the model", async () => {
    const limiter = new FixedWindowLimiter({ limit: 1, windowMs: 60_000 });
    const s = await scene({ limiters: { aiChat: limiter } });
    const noteId = await s.note();
    await seedShare(s.db, noteId, s.bob.id, "editor");
    const [id, dropped] = await s.suggest(noteId, await s.over(noteId, "delete", ["p1"]), await s.over(noteId, "delete", ["p3"]));
    await s.act("drop", [dropped!]);
    const asked = s.chat.up.requests.length;

    const answers = await Promise.all([s.regenerate(id!, s.bob), s.regenerate(randomUUID(), s.bob), s.regenerate("nonsense", s.bob)]);
    expect(answers.map(a => [a.status, a.res.body])).toEqual(Array(3).fill([404, answers[1]!.res.body]));
    expect((await s.regenerate(dropped!)).code).toBe("already_decided");
    expect(limiter.consume(s.alice.id)).toBe(true);
    const limited = await s.regenerate(id!);
    expect([limited.status, limited.code]).toEqual([429, "too_many_requests"]);

    await s.db.update(siteSettings).set({ aiChatEnabled: false });
    expect((await s.regenerate(id!)).status).toBe(404);
    await s.db.update(siteSettings).set({ aiChatEnabled: true });
    await s.db.update(aiProviders).set({ enabled: false });
    const off = await s.regenerate(id!);
    expect([off.status, off.code]).toEqual([503, "ai_chat_unavailable"]);
    expect(s.chat.up.requests.length).toBe(asked);
  });

  it("asks for edit access", async () => {
    const s = await scene();
    const { id: groupId } = await seedGroup(s.db, "Team", [{ userId: s.alice.id, role: "member" }]);
    const noteId = await s.note({ groupId });
    const [id] = await s.suggest(noteId, await s.over(noteId, "delete", ["p1"]));
    await setMemberRole(s.db, groupId, s.alice.id, await seedRole(s.db, groupId, "reader", { canRead: true }));
    const r = await s.regenerate(id!);
    expect([r.status, r.code]).toEqual([403, "forbidden"]);
  });

  it("holds links and outside media to the rules of a first proposal", async () => {
    const s = await scene();
    const { id: groupId } = await seedGroup(s.db, "Team", [{ userId: s.alice.id, role: "member" }]);
    const { id: personal } = await seedNote(s.db, { ownerId: s.alice.id }, { title: "Private plans" });
    const { id: kept } = await seedNote(s.db, { ownerId: s.alice.id }, { title: "Already linked" });
    const linking: AnyPartialBlock = { id: "l1", type: "paragraph", content: [{ type: "link", href: `/notes/${kept}`, content: "old link" }] };
    const noteId = await s.note({ groupId }, [linking, P("p2", "two")]);
    const [id] = await s.suggest(noteId, await s.over(noteId, "rewrite", ["p2"], [text("TWO")]));
    const missing = randomUUID();
    s.chat.setModel(reply(`[old link](/notes/${kept}) [made up](/notes/${missing}) see /notes/${personal}\n\n![chart](https://elsewhere.example/c.png)`));

    const r = await s.regenerate(id!);
    const stored = JSON.stringify(r.suggestion!.blocks);
    expect(stored).toContain(kept);
    expect(stored).toContain("made up");
    expect(stored).not.toContain(missing);
    expect(stored).not.toContain(personal);
    expect(stored).not.toContain("Private plans");
    expect(stored).not.toContain("elsewhere.example");
    expect(r.suggestion!.leftOut).toBe(1);
  });

  it("numbers a list item as the place asks", async () => {
    const s = await scene();
    const item = (id: string, content: string, start?: number): AnyPartialBlock => ({ id, type: "numberedListItem", content, ...(start === undefined ? {} : { props: { start } }) });
    const noteId = await s.note(undefined, [item("n1", "five", 5), item("n2", "six")]);
    const [first, second] = await s.suggest(noteId, await s.over(noteId, "rewrite", ["n1"], [item("x", "5")]), await s.over(noteId, "rewrite", ["n2"], [item("y", "6")]));
    s.chat.setModel(reply("1. again"));
    const startOf = (made: EditSuggestionDto) => (made.blocks[0] as { props?: { start?: number } }).props?.start;
    expect(startOf((await s.regenerate(first!)).suggestion!)).toBe(5);
    s.chat.setModel(reply("9. again"));
    expect(startOf((await s.regenerate(second!)).suggestion!)).toBeUndefined();
  });

  it("shows the earlier suggestion with a link's title", async () => {
    const s = await scene();
    const { id: target } = await seedNote(s.db, { ownerId: s.alice.id }, { title: "Packing list" });
    const noteId = await s.note();
    const link: AnyPartialBlock = { type: "paragraph", content: [{ type: "link", href: `/notes/${target}`, content: "what to bring" }] };
    const [id] = await s.suggest(noteId, await s.over(noteId, "rewrite", ["p2"], [link]));
    s.chat.setModel(reply("x"));
    await s.regenerate(id!);
    expect(s.prompt()[1]).toContain(`<suggestion>\n[what to bring](/notes/${target})\n</suggestion>`);
    expect((await s.db.select().from(aiMessages).where(eq(aiMessages.conversationId, s.conversation.id)).orderBy(asc(aiMessages.seq))).length).toBe(5);
  });

  it("shows new knowledge in the earlier suggestion without its pending id, so that it can be copied", async () => {
    const s = await scene();
    const heading = (id: string, props: object = {}): AnyPartialBlock => ({ id, type: "heading", content: "Topic", props: { level: 2, ...props } });
    const noteId = await s.note(undefined, [heading("h1"), P("p2", "two")]);
    const [id] = await s.suggest(noteId, await s.over(noteId, "rewrite", ["h1"], [heading("x", { knowledgeId: "k_new:0", knowledgeWhen: "asked" })]));
    s.chat.setModel((b, res) => writeSse(res, textReply(/<suggestion>\n([\s\S]*)\n<\/suggestion>/.exec(b.messages.at(-1)!.content as string)![1]!)));
    const r = await s.regenerate(id!);
    expect(s.prompt()[1]).toContain("when: asked");
    expect(s.prompt()[1]).not.toContain("k_new:");
    expect(r.suggestion!.blocks).toMatchObject([{ type: "heading", props: { knowledgeWhen: "asked" } }]);
  });
});
