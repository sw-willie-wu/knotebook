import { describe, expect, it } from "vitest";
import { SITE_LIMITS, type ChatToolDisplay } from "@knotebook/shared";
import { createChatRecorder, RECORD_JSON_MAX, RECORD_ROWS_MAX, RECORD_TEXT_MAX, type StoredReadRecord } from "../../src/ai/chat/record.js";
import { chatRecordDto, searchCutOf, type ChatReadLookup } from "../../src/ai/chat/record-view.js";

const NOTE = "22222222-2222-4222-8222-22222222222a";
const FILE = "33333333-3333-4333-8333-33333333333b";
const SEARCH: ChatToolDisplay = { kind: "search", query: "plan", count: 2 };
const OUTLINE: ChatToolDisplay = { kind: "outline", noteId: NOTE, title: "Roadmap" };
const LIST: ChatToolDisplay = { kind: "list", count: 30 };
const counts = { notes: 1, files: 2, links: 3, inaccessible: 4, more: true };

// jsonb writes a space after every colon and comma, which only makes the stored text longer.
const asJsonb = (value: unknown): string =>
  Array.isArray(value)
    ? `[${value.map(asJsonb).join(", ")}]`
    : value !== null && typeof value === "object"
      ? `{${Object.entries(value).map(([k, v]) => `${JSON.stringify(k)}: ${asJsonb(v)}`).join(", ")}}`
      : JSON.stringify(value);

describe("what an answer's record keeps", () => {
  it("the reads and the text before them in order, without the answer", () => {
    const r = createChatRecorder();
    r.read(0, { kind: "conversation_references", ...counts });
    r.delta(1, "Let me ");
    r.delta(1, "look.");
    r.read(1, SEARCH);
    r.read(1, OUTLINE);
    r.delta(2, "The answer.");
    expect(r.finish("The answer.")).toEqual({
      rows: [
        { step: 0, kind: "conversation_references", ...counts },
        { step: 1, text: "Let me look." },
        { step: 1, kind: "search", query: "plan", count: 2 },
        { step: 1, kind: "outline", noteId: NOTE },
      ],
    });
  });

  it("the text of the last step when no answer is stored", () => {
    const r = createChatRecorder();
    r.read(1, SEARCH);
    r.delta(2, "Half a thought");
    expect(r.finish("")!.rows.at(-1)).toEqual({ step: 2, text: "Half a thought" });
  });

  it("the kinds never fully searched, also when the row of the search was left out", () => {
    const r = createChatRecorder();
    for (let i = 0; i < RECORD_ROWS_MAX; i++) r.read(1, OUTLINE);
    r.read(1, { ...SEARCH, incomplete: ["library"] });
    const record = r.finish("done", ["library"])!;
    expect(record.cut).toEqual({ reads: 1 });
    expect(searchCutOf(record)).toEqual(["library"]);
    expect(createChatRecorder().finish("done", [])).toBeNull();
    const none = createChatRecorder();
    none.read(1, SEARCH);
    expect(none.finish("done", [])).not.toHaveProperty("searchCut");
  });

  it("only kinds this version knows are given on", () => {
    const of = (searchCut: unknown) => searchCutOf({ rows: [], searchCut } as unknown as StoredReadRecord);
    expect(of(["library", "later", "note"])).toEqual(["note", "library"]);
    for (const bad of [undefined, [], ["later"], "note", null]) expect(of(bad)).toBeUndefined();
    expect(searchCutOf(null)).toBeUndefined();
  });

  it("ids and numbers, never a title or a file name", () => {
    const r = createChatRecorder();
    const secret = "Secret name";
    const upper = NOTE.toUpperCase();
    r.read(1, { kind: "outline", noteId: upper, title: secret });
    r.read(1, { kind: "section", noteId: upper, title: secret });
    r.read(1, { kind: "sections", noteId: upper, title: secret, count: 3 });
    r.read(1, { kind: "references", noteId: upper, title: secret, ...counts });
    r.read(1, { kind: "attachment", noteId: upper, title: secret, fileName: secret, readable: true }, FILE.toUpperCase());
    r.read(1, { kind: "attachment", noteId: upper, title: secret, fileName: secret, readable: false, reason: "pending" }, FILE);
    r.read(1, { kind: "reference_file", noteId: upper, title: secret, fileName: secret, readable: true }, FILE);
    r.read(1, { kind: "reference_file", noteId: null, title: null, fileName: secret, readable: false, reason: "failed" }, FILE);
    r.read(1, { kind: "search_file", fileName: secret, query: "plan", count: 3, noteId: upper, source: "attachment" }, FILE.toUpperCase());
    r.read(1, { kind: "search_file", fileName: secret, query: "plan", count: 0, noteId: null, source: "library" }, FILE);
    r.read(1, { kind: "failed", reason: "not_found" });
    const record = r.finish("done")!;
    expect(JSON.stringify(record)).not.toContain(secret);
    expect(record.rows).toEqual([
      { step: 1, kind: "outline", noteId: NOTE },
      { step: 1, kind: "section", noteId: NOTE },
      { step: 1, kind: "sections", noteId: NOTE, count: 3 },
      { step: 1, kind: "references", noteId: NOTE, ...counts },
      { step: 1, kind: "attachment", noteId: NOTE, uploadId: FILE, readable: true },
      { step: 1, kind: "attachment", noteId: NOTE, uploadId: FILE, readable: false, reason: "pending" },
      { step: 1, kind: "reference_file", noteId: NOTE, itemId: FILE, readable: true },
      { step: 1, kind: "reference_file", noteId: null, itemId: FILE, readable: false, reason: "failed" },
      { step: 1, kind: "search_file", noteId: NOTE, query: "plan", count: 3, uploadId: FILE },
      { step: 1, kind: "search_file", noteId: null, query: "plan", count: 0, itemId: FILE },
      { step: 1, kind: "failed", reason: "not_found" },
    ]);
  });

  it("nothing for a question that read nothing, or had no references to read", () => {
    const r = createChatRecorder();
    r.read(0, { kind: "no_references" });
    r.delta(1, "An answer.");
    expect(r.finish("An answer.")).toBeNull();
    const blank = createChatRecorder();
    blank.delta(1, " \n");
    expect(blank.finish("")).toBeNull();
  });

  it("characters jsonb refuses are removed or replaced, also when a pair arrives in two pieces", () => {
    const r = createChatRecorder();
    r.delta(1, "a\u0000b\ud83d");
    r.delta(1, "\ude00 \ud800");
    r.read(1, { kind: "search", query: "x\udc00", count: 0 });
    expect(r.finish("y")!.rows).toEqual([
      { step: 1, text: "ab\u{1F600} \uFFFD" },
      { step: 1, kind: "search", query: "x\uFFFD", count: 0 },
    ]);
  });
});

describe("the caps", () => {
  it("over the row cap the oldest stay, and the reads left out are counted, pages of a note list in a row once", () => {
    const r = createChatRecorder();
    for (let i = 0; i < RECORD_ROWS_MAX; i++) r.read(i, OUTLINE);
    expect(r.finish("x")).not.toHaveProperty("cut");
    r.read(300, LIST);
    r.read(300, LIST);
    r.delta(301, "More text");
    r.read(301, LIST);
    r.read(301, SEARCH);
    const record = r.finish("x")!;
    expect(record.rows).toHaveLength(RECORD_ROWS_MAX);
    expect(record.rows[0]).toEqual({ step: 0, kind: "outline", noteId: NOTE });
    expect(record.cut).toEqual({ reads: 3 });
  });

  it("a page of the list the record ends with isn't another read", () => {
    const r = createChatRecorder();
    for (let i = 1; i < RECORD_ROWS_MAX; i++) r.read(i, OUTLINE);
    r.read(300, LIST);
    r.read(300, LIST);
    expect(r.finish("x")!.cut).toEqual({ reads: 0 });
  });

  it("over the text cap the text ends there and everything after it is left out", () => {
    const r = createChatRecorder();
    r.delta(1, "a".repeat(RECORD_TEXT_MAX - 5));
    r.read(1, SEARCH);
    r.delta(2, "bcdef");
    r.read(2, OUTLINE);
    const record = r.finish("x")!;
    expect(record.rows.map(row => ("text" in row ? row.text.at(-1) : row.kind))).toEqual(["a", "search", "b"]);
    expect(record.cut).toEqual({ reads: 1 });
  });

  it("the words of a search in one file count toward the text cap, as those of any search do", () => {
    const r = createChatRecorder();
    r.read(1, { kind: "search_file", fileName: "f", query: "a".repeat(RECORD_TEXT_MAX), count: 1, noteId: null, source: "library" }, FILE);
    r.read(1, { ...SEARCH, query: "b" });
    expect(r.finish("x")).toMatchObject({ rows: [{ kind: "search_file" }], cut: { reads: 1 } });
  });

  it("text that fits exactly isn't cut, and a search after it is", () => {
    const r = createChatRecorder();
    r.delta(1, "a".repeat(RECORD_TEXT_MAX));
    expect(r.finish("")).toEqual({ rows: [{ step: 1, text: "a".repeat(RECORD_TEXT_MAX) }] });
    r.read(1, SEARCH);
    r.read(1, OUTLINE);
    expect(r.finish("")).toMatchObject({ rows: [{ step: 1 }], cut: { reads: 2 } });
  });

  it("the largest record stays within the database's limit", () => {
    const r = createChatRecorder();
    r.delta(100, "\n\u0001\"".repeat(RECORD_TEXT_MAX));
    for (let i = 0; i < 300; i++) r.read(100, { kind: "reference_file", noteId: NOTE, title: "t", fileName: "f", readable: false, reason: "unsupported" }, FILE);
    // As many files, and as scattered parts, as one question can read.
    for (let i = 0; i < SITE_LIMITS.aiChatMaxToolCalls.max; i++) {
      const id = `33333333-3333-4333-8333-${String(i).padStart(12, "0")}`;
      r.read(100, { kind: "reference_file", noteId: NOTE, title: "t", fileName: "f", readable: true }, id, { parts: 999_999, cut: true, read: [{ id: `sec${900_000 + i * 2}`, from: 0, to: 1, end: false, noText: false }] });
    }
    const text = r.finish("x")!;
    expect(text.files).toHaveLength(SITE_LIMITS.aiChatMaxToolCalls.max);
    expect(asJsonb(text).length).toBeLessThanOrEqual(RECORD_JSON_MAX);
    const reads = createChatRecorder();
    for (let i = 0; i < 300; i++) reads.read(100, { kind: "references", noteId: NOTE, title: "t", notes: 200, files: 200, links: 200, inaccessible: 200, more: false });
    expect(asJsonb(reads.finish("x")).length + RECORD_TEXT_MAX).toBeLessThanOrEqual(RECORD_JSON_MAX);
  });

  it("files past the database's limit are left out, the rest and the rows stay", () => {
    const r = createChatRecorder();
    for (let i = 0; i < 1_000; i++) {
      const id = `33333333-3333-4333-8333-${String(i).padStart(12, "0")}`;
      r.read(1, { kind: "reference_file", noteId: NOTE, title: "t", fileName: "f", readable: true }, id, { parts: 999_999, cut: true, read: [{ id: `sec${900_000 + i * 2}`, from: 0, to: 1, end: false, noText: false }] });
    }
    const record = r.finish("x")!;
    expect(record.rows).toHaveLength(RECORD_ROWS_MAX);
    expect(record.files!.length).toBeGreaterThan(SITE_LIMITS.aiChatMaxToolCalls.max);
    expect(record.files![0]!.id).toMatch(/0000$/);
    expect(asJsonb(record).length).toBeLessThanOrEqual(RECORD_JSON_MAX);
    expect(asJsonb(record).length).toBeGreaterThan(RECORD_JSON_MAX - 500);
  });
});

describe("the record as it is loaded", () => {
  const lookup = (o: Partial<{ title: string; upload: string; item: string }>): ChatReadLookup => ({
    notes: new Map(o.title === undefined ? [] : [[NOTE, { title: o.title, ownerId: null, groupId: null }]]),
    uploadName: () => o.upload ?? null,
    itemName: () => o.item ?? null,
  });
  const record: StoredReadRecord = {
    rows: [
      { step: 0, text: "First" },
      { step: 0, kind: "outline", noteId: NOTE },
      { step: 2, kind: "attachment", noteId: NOTE, uploadId: FILE, readable: true },
      { step: 2, kind: "reference_file", noteId: null, itemId: FILE, readable: false, reason: "pending" },
    ],
    cut: { reads: 4 },
  };

  it("takes the names of now, and gives no file id", () => {
    expect(chatRecordDto(record, lookup({ title: "New title", upload: "a.pdf", item: "b.pdf" }))).toEqual({
      steps: [
        { step: 0, text: "First", tools: [{ kind: "outline", noteId: NOTE, title: "New title" }] },
        {
          step: 2,
          text: "",
          tools: [
            { kind: "attachment", noteId: NOTE, title: "New title", fileName: "a.pdf", readable: true },
            { kind: "reference_file", noteId: null, title: null, fileName: "b.pdf", readable: false, reason: "pending" },
          ],
        },
      ],
      cut: { reads: 4 },
    });
  });

  it("a note or file that can't be opened is a row without its name or id", () => {
    const dto = chatRecordDto(record, lookup({ upload: "a.pdf" }));
    expect(dto.steps.map(s => s.tools)).toEqual([
      [{ kind: "unavailable", target: "note", readable: true }],
      [
        { kind: "unavailable", target: "file", readable: true },
        { kind: "unavailable", target: "file", readable: false },
      ],
    ]);
  });

  const tools = (rows: object[], l: ChatReadLookup) => chatRecordDto({ rows: rows.map(row => ({ step: 1, ...row })) } as unknown as StoredReadRecord, l).steps.flatMap(s => s.tools);

  it("a search stored before files were counted, and one with every number, load as they are", () => {
    const old = { kind: "search", query: "plan", count: 2 };
    const later = { kind: "search", query: "plan", count: 0, attachments: 1, library: 3, incomplete: ["note"] };
    const filesOnly = { kind: "search", query: "plan", library: 3 };
    expect(tools([old, later, filesOnly], lookup({}))).toEqual([old, later, filesOnly]);
  });

  it("a search in one file has the file's name of now, or none when it can't be opened; its note only while that can be", () => {
    const upload = { kind: "search_file", noteId: NOTE, query: "plan", count: 3, uploadId: FILE };
    const item = { kind: "search_file", noteId: NOTE, query: "plan", count: 1, itemId: FILE };
    expect(tools([upload, item], lookup({ title: "T", upload: "a.pdf", item: "b.pdf" }))).toEqual([
      { kind: "search_file", fileName: "a.pdf", query: "plan", count: 3, noteId: NOTE, source: "attachment" },
      { kind: "search_file", fileName: "b.pdf", query: "plan", count: 1, noteId: NOTE, source: "library" },
    ]);
    expect(tools([item], lookup({ item: "b.pdf" }))).toEqual([{ kind: "search_file", fileName: "b.pdf", query: "plan", count: 1, noteId: null, source: "library" }]);
    const closed = { kind: "unavailable", target: "file", readable: true };
    expect(tools([upload, item, { ...upload, uploadId: null }], lookup({ title: "T" }))).toEqual([closed, closed, closed]);
  });

  it("leaves out a kind this version doesn't know", () => {
    const later = { rows: [{ step: 1, kind: "later" }, { step: 1, kind: "list", count: 1 }] } as unknown as StoredReadRecord;
    expect(chatRecordDto(later, lookup({})).steps).toEqual([{ step: 1, text: "", tools: [{ kind: "list", count: 1 }] }]);
  });
});
