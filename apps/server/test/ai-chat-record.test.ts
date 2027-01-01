import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { and, eq, sql } from "drizzle-orm";
import { Client } from "pg";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import type { ChatConversationDto, ChatMessageDto, ChatNoteDto, ChatRecordStepDto, ChatToolDisplay } from "@knotebook/shared";
import { CLOSING_MESSAGE } from "../src/ai/chat/strings.js";
import type { StoredReadRecord, StoredRow } from "../src/ai/chat/record.js";
import { aiChatNotes, aiMessages, aiModels, groupMembers, noteReferences, noteShares, notes, spaceItems, uploads } from "../src/db/schema.js";
import { chatApp, type ChatEvent } from "./ai-chat-helpers.js";
import { seedUpload } from "./copy-helpers.js";
import { insertLibraryFile, PDF, seedExtraction } from "./extraction-helpers.js";
import { seedGroup, seedNote, seedShare, seedUser, type SeededUser } from "./group-helpers.js";
import { referenceItem, seedLibraryFileWithText } from "./reference-text-helpers.js";
import { attachment } from "./search-groups-helpers.js";
import { seedIndexedNote } from "./search-helpers.js";
import { c, callReply, textReply, writeSse } from "./unit/chat-upstream-fake.js";

type Scene = Awaited<ReturnType<typeof chatApp>>;
const UNREADABLE_NOTE: ChatToolDisplay = { kind: "unavailable", target: "note", readable: true };
const UNREADABLE_FILE: ChatToolDisplay = { kind: "unavailable", target: "file", readable: true };

const lastAnswer = async (s: Scene, u: SeededUser, conv: string): Promise<ChatMessageDto> =>
  ((await s.call(u, "GET", `/api/ai/chat/conversations/${conv}`)).json() as ChatConversationDto).messages.at(-1)!;
const storedRecord = async (s: Scene, conv: string): Promise<StoredReadRecord | null> =>
  (await s.ctx.db.select({ record: aiMessages.readRecord }).from(aiMessages).where(and(eq(aiMessages.conversationId, conv), eq(aiMessages.role, "assistant"))))[0]!.record;

/** What the page that asked shows above the answer: the steps it was sent, without the one that became the answer. */
function shown(events: readonly ChatEvent[], answer: string): ChatRecordStepDto[] {
  const steps: ChatRecordStepDto[] = [];
  for (const e of events) {
    if (e.event !== "delta" && e.event !== "tool") continue;
    const n = e.data.step as number;
    let step = steps.find(s => s.step === n);
    if (!step) steps.push((step = { step: n, text: "", tools: [] }));
    if (e.event === "delta") step.text += e.data.text as string;
    else step.tools.push(e.data.display as ChatToolDisplay);
  }
  return steps.at(-1)?.tools.length === 0 && answer !== "" ? steps.slice(0, -1) : steps;
}

async function conversationWith(s: Scene, u: SeededUser, rows: StoredRow[], sourceNoteIds: string[] = []): Promise<string> {
  const conv = await s.create(u);
  await s.ctx.db.insert(aiMessages).values([
    { conversationId: conv, seq: 1, role: "user", text: "q", status: "complete" },
    { conversationId: conv, seq: 2, role: "assistant", text: "a", status: "complete", sourceNoteIds, readRecord: { rows } },
  ]);
  return conv;
}
const toolsOf = async (s: Scene, u: SeededUser, conv: string) => (await lastAnswer(s, u, conv)).record!.steps.flatMap(step => step.tools);

describe("an answer's record after a reload", () => {
  it("is what the page was sent while it ran, names included, though none is stored; the next question doesn't carry it", async () => {
    const s = await chatApp({ extractor: true });
    const alice = await seedUser(s.ctx.db);
    const note = await seedIndexedNote(s.ctx.db, { ownerId: alice.id }, "Orchard secret", [{ id: "p0", text: "harvest" }]);
    const attached = await seedUpload(s.ctx.db, s.ctx.uploadsDir, note.id, alice.id, Buffer.from("%PDF-1.4\n"), { mime: PDF, fileName: "attached-secret.pdf" });
    await seedExtraction(s.ctx.db, attached, { status: "done", segments: [{ number: 1, source: "text_layer", text: "alpha" }] });
    const cited = await insertLibraryFile(s.ctx.db, { ownerId: alice.id }, { fileName: "cited-secret.pdf" });
    await referenceItem(s.ctx.db, note.id, cited);
    const own = await seedLibraryFileWithText(s.ctx.db, { ownerId: alice.id }, [{ number: 1, text: "page" }], { fileName: "own-secret.pdf" });
    const shownFile = await attachment(s.ctx.db, note.id, alice.id, { name: "shown-secret.pdf", pages: ["alpha"] });
    const conv = await s.create(alice);
    await s.call(alice, "POST", `/api/ai/chat/conversations/${conv}/references`, { targets: [{ kind: "item", itemId: own }] });
    const calls: Array<[string, unknown]> = [
      ["search_notes", { query: "harvest" }],
      ["search_notes", { query: "page", file_id: own.toUpperCase() }],
      ["search_notes", { query: "alpha", file_id: shownFile }],
      ["list_notes", {}],
      ["read_note_outline", { note_id: note.id.toUpperCase() }],
      ["read_note_section", { note_id: note.id, section_ids: ["_top"] }],
      ["list_note_references", { note_id: note.id }],
      ["read_note_attachment", { note_id: note.id, upload_id: `/api/uploads/${attached.toUpperCase()}` }],
      ["read_note_attachment", { note_id: note.id, space_item_id: cited.toUpperCase() }],
      ["read_note_attachment", { space_item_id: own }],
      ["read_note_outline", { note_id: randomUUID() }],
    ];
    s.setModel((_b, res, step) => {
      const call = calls[step - 1];
      writeSse(res, call ? [...(step === 5 ? [c({ content: "PREAMBLE, then more." })] : []), ...callReply(...call)] : textReply("The answer."));
    });
    const { events } = await s.ask(alice, conv, "look it all up");
    expect(events.at(-1)!.data).toMatchObject({ status: "complete" });
    const answer = await lastAnswer(s, alice, conv);
    const expected = shown(events, answer.text);
    expect(expected.flatMap(step => step.tools).map(d => d.kind)).toEqual([
      "conversation_references", "search", "search_file", "search_file", "list", "outline", "section", "references", "attachment", "reference_file", "reference_file", "failed",
    ]);
    // Only the id's letter case can differ: the event repeats what the model wrote.
    const lower = (steps: ChatRecordStepDto[]) => steps.map(step => ({ ...step, tools: step.tools.map(d => ("noteId" in d && d.noteId !== null ? { ...d, noteId: d.noteId.toLowerCase() } : d)) }));
    expect(answer.record).toEqual({ steps: lower(expected) });
    expect(JSON.stringify(await storedRecord(s, conv))).not.toContain("secret");

    const from = s.up.raw.length;
    s.setModel((_b, res) => writeSse(res, textReply("Again.")));
    await s.ask(alice, conv, "and now?");
    expect(s.up.raw[from]).toContain("The answer.");
    expect(s.up.raw[from]).not.toContain("PREAMBLE");
    expect(s.up.raw[from]).not.toContain("Orchard secret");
  });

  it.each([
    ["stopped at the step limit", "stopped", "Partly."],
    ["failed", "error", ""],
  ] as const)("is kept for an answer that %s", async (_label, status, text) => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    await s.ctx.siteLimits.update(s.admin.id, { aiChatMaxSteps: 2 });
    const conv = await s.create(alice);
    s.setModel((_b, res, step) => {
      if (step === 1) return writeSse(res, [c({ content: "First, a list." }), ...callReply("list_notes", {})]);
      if (status === "stopped") return writeSse(res, [c({ content: "Partly." }), ...callReply("list_notes", {})]);
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write(`data: ${JSON.stringify(c({ content: "Half a thought" }))}\n\n`);
      setTimeout(() => res.destroy(), 50);
    });
    const { events } = await s.ask(alice, conv, "list them");
    const answer = await lastAnswer(s, alice, conv);
    expect(answer).toMatchObject({ status, text });
    expect(answer.record).toEqual({ steps: shown(events, text) });
    expect(answer.record!.steps.map(step => step.text)).toEqual(status === "error" ? ["First, a list.", "Half a thought"] : ["First, a list."]);
  });

  describe("an unfinished search", () => {
    async function slowScene() {
      const state = { slow: true };
      const s = await chatApp({
        extractor: true,
        app: { searchGroupsTestHooks: { tuning: { groupMs: 300, minStatementMs: 20 }, beforeStatement: async (tx, step, kind) => void (state.slow && kind === "library" && step !== "probe" && (await tx.execute(sql`select pg_sleep(3)`))) } },
      });
      const alice = await seedUser(s.ctx.db);
      return { s, state, alice, conv: await s.create(alice) };
    }
    const end = (events: readonly ChatEvent[]) => events.at(-1)!.data;

    it("is told with the end and after a reload, and to the model when it has to answer", async () => {
      const { s, alice, conv } = await slowScene();
      await s.ctx.siteLimits.update(s.admin.id, { aiChatMaxSteps: 3 });
      const from = s.up.requests.length;
      s.setModel((_b, res, step) => writeSse(res, step < 3 ? callReply("search_notes", { query: "harvest" }) : textReply("Nothing.")));
      const { events } = await s.ask(alice, conv, "when?");
      expect(end(events)).toMatchObject({ status: "complete", searchCut: ["library"] });
      expect(await lastAnswer(s, alice, conv)).toMatchObject({ text: "Nothing.", searchCut: ["library"] });
      const [, second, closing] = s.up.requests.slice(from);
      expect(second!.messages.at(-1)!.content).toContain("If no later search finishes: Begin your answer by telling the user what was not fully searched.");
      expect(closing!.messages.at(-2)!.content).toContain("Don't search again for this question");
      expect(closing!.messages.at(-1)!.content).toMatch(/^Not fully searched for this question: library files\. Begin your answer/);
      expect(String(closing!.messages.at(-1)!.content).endsWith(CLOSING_MESSAGE)).toBe(true);
    });

    it("isn't told once the same search has finished, nor of the next question", async () => {
      const { s, state, alice, conv } = await slowScene();
      s.setModel((_b, res, step) => {
        state.slow = step === 1;
        writeSse(res, step < 3 ? callReply("search_notes", { query: "harvest" }) : textReply("None."));
      });
      const { events } = await s.ask(alice, conv, "when?");
      expect(events.filter(e => e.event === "tool").map(e => (e.data.display as { incomplete?: string[] }).incomplete)).toEqual([["library"], undefined]);
      expect(end(events)).not.toHaveProperty("searchCut");
      expect(await lastAnswer(s, alice, conv)).not.toHaveProperty("searchCut");
      s.setModel((_b, res, step) => {
        state.slow = true;
        writeSse(res, step === 1 ? callReply("search_notes", { query: "harvest" }) : textReply("None."));
      });
      expect(end((await s.ask(alice, conv, "and?")).events)).toMatchObject({ searchCut: ["library"] });
      s.setModel((_b, res) => writeSse(res, textReply("Hello.")));
      expect(end((await s.ask(alice, conv, "hello")).events)).not.toHaveProperty("searchCut");
    });
  });

  it("a search over the person's search limit counts as unfinished, until the same search has finished", async () => {
    const search = new FixedWindowLimiter({ limit: 1_000, windowMs: 60_000 });
    const s = await chatApp({ limiters: { search } });
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    const all = ["note", "attachment", "library"];
    const consume = vi.spyOn(search, "consume");
    consume.mockReturnValueOnce(false);
    s.setModel((_b, res, step) => writeSse(res, step === 1 ? callReply("search_notes", { query: "harvest" }) : textReply("Nothing.")));
    expect((await s.ask(alice, conv, "when?")).events.at(-1)!.data).toMatchObject({ status: "complete", searchCut: all });
    expect(await lastAnswer(s, alice, conv)).toMatchObject({ searchCut: all, record: { steps: [{ tools: [{ kind: "failed", reason: "too_many_requests" }] }] } });

    consume.mockReturnValueOnce(false);
    s.setModel((_b, res, step) => writeSse(res, step < 3 ? callReply("search_notes", { query: "harvest" }) : textReply("None.")));
    expect((await s.ask(alice, conv, "and now?")).events.at(-1)!.data).not.toHaveProperty("searchCut");
    expect(await lastAnswer(s, alice, conv)).not.toHaveProperty("searchCut");
  });

  it("an answer that read nothing, and one stored without a record, have none", async () => {
    const s = await chatApp();
    const alice = await seedUser(s.ctx.db);
    const conv = await s.create(alice);
    await s.ask(alice, conv, "hello");
    expect(await lastAnswer(s, alice, conv)).not.toHaveProperty("record");
  });
});

describe("how much of a file was read, on the note's card", () => {
  it("counts the pages read whole in this answer and the ones before it, before and after the note is created, and goes away when all are read", async () => {
    const s = await chatApp({ extractor: true });
    const alice = await seedUser(s.ctx.db);
    const pages = Array.from({ length: 4 }, (_, i) => ({ number: i + 1, text: i === 1 ? "z".repeat(4_500) : `page ${i + 1}` }));
    const file = await seedLibraryFileWithText(s.ctx.db, { ownerId: alice.id }, pages, { fileName: "wells.pdf" });
    const conv = await s.create(alice);
    await s.call(alice, "POST", `/api/ai/chat/conversations/${conv}/references`, { targets: [{ kind: "item", itemId: file }] });
    const asks = async (...reads: object[]) => {
      s.setModel((_b, res, step) => writeSse(res, reads[step - 1] ? callReply("read_note_attachment", { space_item_id: file, ...reads[step - 1] }) : callReply("create_note", { title: "Wells", content: "Painted." })));
      const { events } = await s.ask(alice, conv, "Make a note of the file", { write_mode: "ask" });
      return (events.at(-1)!.data as { note: ChatNoteDto }).note;
    };
    const first = await asks({ section_ids: ["p1", "p2"] });
    expect(first.files).toEqual([{ fileName: "wells.pdf", unit: "page", parts: 4, read: 1, partly: 1 }]);
    expect((await storedRecord(s, conv))!.files).toEqual([{ source: "item", id: file, noteId: null, parts: 4, read: "p1", partly: "p2" }]);
    const made = await s.call(alice, "POST", `/api/ai/chat/notes/${first.id}/create`, { title: "Wells" });
    expect(made.statusCode, made.body).toBe(200);
    expect((await lastAnswer(s, alice, conv)).note).toMatchObject({ state: "created", files: first.files });

    // Reads nothing itself, so its note is made from what the answer before it read.
    expect((await asks()).files).toEqual(first.files);
    expect((await asks({ section_id: "p2" }, { section_id: "p2", offset: 4_000 }, { section_id: "p3" })).files).toEqual([{ fileName: "wells.pdf", unit: "page", parts: 4, read: 3 }]);
    expect(await asks({ section_id: "p4" })).not.toHaveProperty("files");
  });

  it("40 pages in one question with a model whose context size is given; the last of the steps stops a file read in order", async () => {
    const s = await chatApp({ extractor: true });
    const alice = await seedUser(s.ctx.db);
    await s.ctx.db.update(aiModels).set({ contextTokens: 262_144 });
    const file = await seedLibraryFileWithText(s.ctx.db, { ownerId: alice.id }, Array.from({ length: 60 }, (_, i) => ({ number: i + 1, text: `page ${i + 1}` })), { fileName: "wells.pdf" });
    const conv = await s.create(alice);
    await s.call(alice, "POST", `/api/ai/chat/conversations/${conv}/references`, { targets: [{ kind: "item", itemId: file }] });
    const tenFrom = (n: number) => callReply("read_note_attachment", { space_item_id: file, section_ids: Array.from({ length: 10 }, (_, i) => `p${n + i}`) });
    s.setModel((_b, res, step) => writeSse(res, step <= 4 ? tenFrom(step * 10 - 9) : textReply("Fine.")));
    await s.ask(alice, conv, "Sum it up");
    expect((await storedRecord(s, conv))!.files).toMatchObject([{ id: file, parts: 60, read: "p1-40" }]);
    expect(await lastAnswer(s, alice, conv)).toMatchObject({ status: "complete", text: "Fine." });
    expect(await lastAnswer(s, alice, conv)).not.toHaveProperty("readCut");

    const admin = await seedUser(s.ctx.db);
    await s.ctx.siteLimits.update(admin.id, { aiChatMaxSteps: 3 });
    s.setModel((b, res, step) => writeSse(res, b.tool_choice === undefined ? tenFrom(step * 10 - 9) : textReply("Fine.")));
    await s.ask(alice, conv, "Sum it up");
    expect(await lastAnswer(s, alice, conv)).toMatchObject({ status: "complete", text: "Fine.", readCut: "calls" });
  });

  it.each([
    ["50 pages in one call with a context size", 262_144, 120, "p1-50"],
    ["fewer when only a quarter of the person's reads would be left", 262_144, 40, "p1-30"],
    ["10 without one", null, 120, "p1-10"],
  ] as const)("%s, asked for as a range", async (_name, contextTokens, rateContentRead, read) => {
    const s = await chatApp({ extractor: true });
    const alice = await seedUser(s.ctx.db);
    await s.ctx.db.update(aiModels).set({ contextTokens });
    await s.ctx.siteLimits.update(s.admin.id, { rateContentRead });
    const file = await seedLibraryFileWithText(s.ctx.db, { ownerId: alice.id }, Array.from({ length: 60 }, (_, i) => ({ number: i + 1, text: `page ${i + 1}` })), { fileName: "wells.pdf" });
    const conv = await s.create(alice);
    await s.call(alice, "POST", `/api/ai/chat/conversations/${conv}/references`, { targets: [{ kind: "item", itemId: file }] });
    let offered = "";
    s.setModel((b, res, step) => {
      if (step === 1) offered = JSON.stringify(b.tools);
      writeSse(res, step === 1 ? callReply("read_note_attachment", { space_item_id: file, section_ids: ["p1-60"] }) : textReply("Fine."));
    });
    await s.ask(alice, conv, "Sum it up");
    expect((await storedRecord(s, conv))!.files).toMatchObject([{ id: file, parts: 60, read }]);
    expect(offered).toContain(`Then read up to ${contextTokens === null ? 10 : 50} parts together`);
  });

  it("a file the reader can't open now isn't named, and an answer from before this was kept has nothing", async () => {
    const s = await chatApp();
    const [alice, bob] = [await seedUser(s.ctx.db), await seedUser(s.ctx.db)];
    const theirs = await insertLibraryFile(s.ctx.db, { ownerId: bob.id }, { fileName: "secret.pdf" });
    const mine = await insertLibraryFile(s.ctx.db, { ownerId: alice.id }, { fileName: "mine.pdf" });
    const files = [theirs, mine].map(id => ({ source: "item" as const, id, noteId: null, parts: 9, read: "p1" }));
    const cards = [];
    for (const record of [{ rows: [], files }, { rows: [] }]) {
      const conv = await s.create(alice);
      const [answer] = await s.ctx.db.insert(aiMessages).values({ conversationId: conv, seq: 1, role: "assistant", text: "a", status: "complete", readRecord: record }).returning();
      await s.ctx.db.insert(aiChatNotes).values({ messageId: answer!.id, title: "T", markdown: "x", state: "draft" });
      cards.push((await lastAnswer(s, alice, conv)).note!);
    }
    expect(cards[0]!.files).toEqual([{ fileName: "mine.pdf", unit: "page", parts: 9, read: 1 }]);
    expect(cards[1]).not.toHaveProperty("files");
  });
});

it.each([
  ["null", null],
  ["a number", 1],
  ["a string", "x"],
  ["an empty object", {}],
  ["no step", { kind: "list", count: 2 }],
  ["text that isn't a string", { step: 1, text: 5 }],
  ["a note id that isn't a UUID", { step: 1, kind: "outline", noteId: "n:1" }],
  ["a numeric note id", { step: 1, kind: "outline", noteId: 5 }],
  ["an object as note id", { step: 1, kind: "outline", noteId: {} }],
  ["an unknown kind with a note id that isn't a UUID", { step: 1, kind: "later", noteId: "n:1" }],
  ["an unknown kind", { step: 1, kind: "later" }],
  ["no note id", { step: 1, kind: "outline" }],
  ["an upload id that isn't a UUID", { step: 1, kind: "attachment", noteId: randomUUID(), uploadId: "u:1", readable: true }],
  ["no upload id", { step: 1, kind: "attachment", noteId: randomUUID(), readable: true }],
  ["an item id that isn't a UUID", { step: 1, kind: "reference_file", noteId: null, itemId: "i:1", readable: true }],
])("a stored row this version can't read (%s) costs neither the conversation nor the other rows", async (_label, row) => {
  const s = await chatApp();
  const alice = await seedUser(s.ctx.db);
  const conv = await conversationWith(s, alice, [row as unknown as StoredRow, { step: 1, kind: "list", count: 3 }]);
  const res = await s.call(alice, "GET", `/api/ai/chat/conversations/${conv}`);
  expect(res.statusCode, res.body).toBe(200);
  const answer = (res.json() as ChatConversationDto).messages.at(-1)!;
  expect(answer.text).toBe("a");
  expect(answer.record!.steps.flatMap(step => step.tools).at(-1)).toEqual({ kind: "list", count: 3 });
});

describe("who may see the names in a record", () => {
  const outline = (noteId: string): StoredRow => ({ step: 1, kind: "outline", noteId });
  const attachment = (noteId: string, uploadId: string): StoredRow => ({ step: 1, kind: "attachment", noteId, uploadId, readable: true });
  const file = (noteId: string | null, itemId: string): StoredRow => ({ step: 1, kind: "reference_file", noteId, itemId, readable: true });

  it("a renamed note shows its title of now; one unshared, in the trash or deleted for good shows none, whatever was read of it", async () => {
    const s = await chatApp();
    const [alice, bob] = [await seedUser(s.ctx.db), await seedUser(s.ctx.db)];
    const mine = await seedNote(s.ctx.db, { ownerId: alice.id }, { title: "Old name" });
    const shared = await seedNote(s.ctx.db, { ownerId: bob.id }, { title: "Hidden title" });
    await seedShare(s.ctx.db, shared.id, alice.id, "viewer");
    const counts = { notes: 5, files: 5, links: 5, inaccessible: 5, more: true };
    const conv = await conversationWith(s, alice, [
      outline(mine.id),
      { step: 1, kind: "section", noteId: shared.id },
      { step: 1, kind: "sections", noteId: shared.id, count: 7 },
      { step: 1, kind: "references", noteId: shared.id, ...counts },
    ]);
    await s.ctx.db.update(notes).set({ title: "New name" }).where(eq(notes.id, mine.id));
    expect(await toolsOf(s, alice, conv)).toEqual([
      { kind: "outline", noteId: mine.id, title: "New name" },
      { kind: "section", noteId: shared.id, title: "Hidden title" },
      { kind: "sections", noteId: shared.id, title: "Hidden title", count: 7 },
      { kind: "references", noteId: shared.id, title: "Hidden title", ...counts },
    ]);

    await s.ctx.db.delete(noteShares).where(eq(noteShares.noteId, shared.id));
    await s.ctx.db.update(notes).set({ deletedAt: new Date(), deletedBy: alice.id }).where(eq(notes.id, mine.id));
    const body = JSON.stringify(await lastAnswer(s, alice, conv));
    expect(await toolsOf(s, alice, conv)).toEqual([UNREADABLE_NOTE, UNREADABLE_NOTE, UNREADABLE_NOTE, UNREADABLE_NOTE]);
    for (const gone of ["New name", "Hidden title", mine.id, shared.id]) expect(body).not.toContain(gone);

    await s.ctx.db.update(notes).set({ deletedAt: null, deletedBy: null }).where(eq(notes.id, mine.id));
    expect((await toolsOf(s, alice, conv))[0]).toMatchObject({ title: "New name" });
    await s.ctx.db.delete(notes).where(eq(notes.id, mine.id));
    expect((await toolsOf(s, alice, conv))[0]).toEqual(UNREADABLE_NOTE);
  });

  it("an attachment needs its note and the note it was uploaded to", async () => {
    const s = await chatApp();
    const [alice, bob] = [await seedUser(s.ctx.db), await seedUser(s.ctx.db)];
    const mine = await seedNote(s.ctx.db, { ownerId: alice.id }, { title: "Mine" });
    const shared = await seedNote(s.ctx.db, { ownerId: bob.id }, { title: "Bob's" });
    await seedShare(s.ctx.db, shared.id, alice.id, "viewer");
    const upload = (noteId: string, fileName: string) => seedUpload(s.ctx.db, s.ctx.uploadsDir, noteId, bob.id, Buffer.from("%PDF-1.4\n"), { mime: PDF, fileName });
    const own = await upload(mine.id, "own.pdf");
    const copied = await upload(shared.id, "copied.pdf");
    const conv = await conversationWith(s, alice, [attachment(mine.id, own), attachment(mine.id, copied), attachment(shared.id, copied), { ...attachment(mine.id, own), readable: false, reason: "pending" } as StoredRow]);
    const display = (noteId: string, title: string, fileName: string) => ({ kind: "attachment", noteId, title, fileName, readable: true });
    expect(await toolsOf(s, alice, conv)).toEqual([
      display(mine.id, "Mine", "own.pdf"),
      display(mine.id, "Mine", "copied.pdf"),
      display(shared.id, "Bob's", "copied.pdf"),
      { ...display(mine.id, "Mine", "own.pdf"), readable: false, reason: "pending" },
    ]);
    const onlyCopied = await conversationWith(s, alice, [attachment(mine.id, copied)]);
    expect(await toolsOf(s, alice, onlyCopied)).toEqual([display(mine.id, "Mine", "copied.pdf")]);
    await s.ctx.db.delete(noteShares).where(eq(noteShares.noteId, shared.id));
    await s.ctx.db.delete(uploads).where(eq(uploads.id, own));
    expect(await toolsOf(s, alice, conv)).toEqual([UNREADABLE_FILE, UNREADABLE_FILE, UNREADABLE_FILE, { kind: "unavailable", target: "file", readable: false }]);
  });

  it("a library file needs its library, or a readable note of the same space that still references it", async () => {
    const s = await chatApp();
    const [alice, bob] = [await seedUser(s.ctx.db), await seedUser(s.ctx.db)];
    const group = await seedGroup(s.ctx.db, `g-${randomUUID().slice(0, 8)}`, [{ userId: alice.id, role: "member" }, { userId: bob.id, role: "member" }]);
    const mine = await seedNote(s.ctx.db, { ownerId: alice.id }, { title: "Mine" });
    const shared = await seedNote(s.ctx.db, { ownerId: bob.id }, { title: "Bob's" });
    await seedShare(s.ctx.db, shared.id, alice.id, "viewer");
    const own = await insertLibraryFile(s.ctx.db, { ownerId: alice.id }, { fileName: "own.pdf" });
    const bobs = await insertLibraryFile(s.ctx.db, { ownerId: bob.id }, { fileName: "bobs.pdf" });
    const groups = await insertLibraryFile(s.ctx.db, { groupId: group.id }, { fileName: "groups.pdf" });
    await referenceItem(s.ctx.db, shared.id, bobs);
    await referenceItem(s.ctx.db, mine.id, bobs);
    await referenceItem(s.ctx.db, mine.id, groups);
    const conv = await conversationWith(s, alice, [file(null, own), file(null, bobs), file(shared.id, bobs), file(mine.id, bobs), file(mine.id, groups)]);
    const display = (noteId: string | null, title: string | null, fileName: string) => ({ kind: "reference_file", noteId, title, fileName, readable: true });
    expect(await toolsOf(s, alice, conv)).toEqual([
      display(null, null, "own.pdf"),
      UNREADABLE_FILE,
      display(shared.id, "Bob's", "bobs.pdf"),
      UNREADABLE_FILE,
      display(mine.id, "Mine", "groups.pdf"),
    ]);

    await s.ctx.db.delete(noteReferences).where(eq(noteReferences.noteId, shared.id));
    await s.ctx.db.delete(groupMembers).where(and(eq(groupMembers.groupId, group.id), eq(groupMembers.userId, alice.id)));
    expect((await toolsOf(s, alice, conv)).slice(2)).toEqual([UNREADABLE_FILE, UNREADABLE_FILE, UNREADABLE_FILE]);

    await referenceItem(s.ctx.db, shared.id, bobs);
    expect((await toolsOf(s, alice, conv))[2]).toEqual(display(shared.id, "Bob's", "bobs.pdf"));
    await referenceItem(s.ctx.db, shared.id, own);
    const viaShared = await conversationWith(s, alice, [file(shared.id, own)]);
    expect(await toolsOf(s, alice, viaShared)).toEqual([display(shared.id, "Bob's", "own.pdf")]);
    await s.ctx.db.delete(noteShares).where(eq(noteShares.noteId, shared.id));
    expect(await toolsOf(s, alice, viaShared)).toEqual([UNREADABLE_FILE]);
    await s.ctx.db.delete(spaceItems).where(eq(spaceItems.id, own));
    expect(await toolsOf(s, alice, conv)).toEqual(Array.from({ length: 5 }, () => UNREADABLE_FILE));
  });

  it("asks the database as often for many reads as for a few", async () => {
    const s = await chatApp();
    const [alice, bob] = [await seedUser(s.ctx.db), await seedUser(s.ctx.db)];
    const rowsOf = async (n: number): Promise<StoredRow[]> => {
      const rows: StoredRow[] = [];
      for (let i = 0; i < n; i++) {
        const note = await seedNote(s.ctx.db, { ownerId: bob.id }, { title: `Note ${i}` });
        await seedShare(s.ctx.db, note.id, alice.id, "viewer");
        const group = await seedGroup(s.ctx.db, `g-${randomUUID().slice(0, 8)}`, [{ userId: alice.id, role: "member" }]);
        const upload = await seedUpload(s.ctx.db, s.ctx.uploadsDir, note.id, bob.id, Buffer.from("x"), { mime: PDF });
        const theirs = await insertLibraryFile(s.ctx.db, { ownerId: bob.id });
        await referenceItem(s.ctx.db, note.id, theirs);
        rows.push(outline(note.id), attachment(note.id, upload), file(note.id, theirs), file(note.id, await insertLibraryFile(s.ctx.db, { groupId: group.id })));
      }
      return rows;
    };
    const queries = async (rows: StoredRow[]): Promise<number> => {
      const conv = await conversationWith(s, alice, rows);
      const spy = vi.spyOn(Client.prototype, "query");
      const tools = await toolsOf(s, alice, conv);
      const n = spy.mock.calls.length;
      spy.mockRestore();
      expect(tools).toHaveLength(rows.length);
      expect(tools.filter(d => d.kind === "unavailable")).toEqual([]);
      return n;
    };
    const few = await queries(await rowsOf(1));
    expect(few).toBeGreaterThan(0);
    expect(await queries(await rowsOf(12))).toBe(few);
  });
});
