import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { sql } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { SearchGroupKind } from "@knotebook/shared";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { SearchGate } from "../src/notes/search-gate.js";
import type { SearchGroupsTestHooks } from "../src/routes/search-groups.js";
import { buildCollabTestApp, buildTestApp, freshLimiters, testConfig } from "./helpers.js";
import { seedContent, seedTokenForUser } from "./editing-helpers.js";
import { seedGroup, seedShare, seedUser } from "./group-helpers.js";
import { mcpPost, rpc } from "./mcp-helpers.js";
import { attachment, libraryFile, note } from "./search-groups-helpers.js";
import { seedIndexedNote, waitIndexed } from "./search-helpers.js";
import { referenceItem, seedLibraryFileWithText } from "./reference-text-helpers.js";

const PASSWORD = "correct-horse-battery";
const configured = { ...testConfig, extractor: { url: new URL("http://127.0.0.1:9"), secret: "s".repeat(40) } };
type Place = { sectionId: string; label?: string; snippet: string; machineRecognized?: true };
type NoteHit = { id: string; words?: string[]; places: number; matches: Place[] } & Record<string, unknown>;
type FileHit = { id: string; source: string; name: string; noteId?: string; words?: string[]; places?: number; matches?: Place[] };
interface Found {
  notes: NoteHit[];
  files: FileHit[];
  totals?: Partial<Record<SearchGroupKind, number>>;
  incomplete?: SearchGroupKind[];
  message?: string;
  nextCursor?: string | null;
}

async function call(app: FastifyInstance, token: string, name: string, args: unknown): Promise<Record<string, unknown>> {
  const res = await mcpPost(app, rpc("tools/call", { name, arguments: args }), { token });
  expect(res.statusCode).toBe(200);
  const result = res.json().result as { isError?: true; content: { text: string }[]; structuredContent: Record<string, unknown> };
  expect(result.isError, result.content[0]!.text).toBeUndefined();
  expect(result.content[0]!.text).toBe(JSON.stringify(result.structuredContent));
  return result.structuredContent;
}
const search = async (app: FastifyInstance, token: string, args: Record<string, unknown>) => (await call(app, token, "search_notes", args)) as unknown as Found;
async function refused(app: FastifyInstance, token: string, args: unknown): Promise<{ code: string; message: string }> {
  const result = (await mcpPost(app, rpc("tools/call", { name: "search_notes", arguments: args }), { token })).json().result as { isError?: true; structuredContent: { code: string; message: string } };
  expect(result.isError).toBe(true);
  return result.structuredContent;
}
const ids = (rows: ReadonlyArray<{ id: string }>) => rows.map(r => r.id);

type Described = { description?: string; properties?: Record<string, Described>; items?: Described; enum?: string[] };
interface ListedTool {
  name: string;
  description: string;
  inputSchema: { properties: Record<string, Described> };
  outputSchema: { properties: Record<string, Described> };
}

/** The SDK's own client over `app.inject`: its `callTool` checks `structuredContent` against the output schema it listed. */
async function sdkClient(app: FastifyInstance, token: string): Promise<Client> {
  const viaInject: FetchLike = async (url, init) => {
    const res = await app.inject({
      method: (init?.method ?? "GET") as "GET" | "POST" | "DELETE",
      url: new URL(url).pathname,
      headers: Object.fromEntries(new Headers(init?.headers).entries()),
      ...(typeof init?.body === "string" ? { payload: init.body } : {}),
    });
    const headers = new Headers();
    for (const [k, v] of Object.entries(res.headers)) if (v !== undefined) headers.set(k, Array.isArray(v) ? v.join(", ") : String(v));
    return new Response(res.body === "" ? null : res.body, { status: res.statusCode, headers });
  };
  const client = new Client({ name: "sdk-client-test", version: "0.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL("http://localhost/api/mcp"), { fetch: viaInject, requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}

async function person(o: { config?: typeof testConfig; hooks?: SearchGroupsTestHooks; searches?: number } = {}) {
  const { app, db } = await buildTestApp({
    config: o.config ?? configured,
    searchGroupsTestHooks: o.hooks,
    ...(o.searches === undefined ? {} : { limiters: freshLimiters({ search: new FixedWindowLimiter({ limit: o.searches, windowMs: 60_000 }) }) }),
  });
  const u = await seedUser(db);
  const { token } = await seedTokenForUser(db, u.id, "notes:read");
  return { app, db, me: u.id, token, find: (args: Record<string, unknown>) => search(app, token, args), refuse: (args: unknown) => refused(app, token, args) };
}

const SYNTAX =
  "Case-insensitive and literal. One of the words is enough, unless some have a leading `+`: those must all be there, and the plain ones then only affect the order. " +
  "`\"exact phrase\"` is one word; `-word` must not be there; `+a OR b` needs either; `intitle:word` must be in the title or file name; `filetype:pdf` finds only such files. " +
  "A single character beside longer words only affects the order; if all are single characters, all must be there. Put spaces between CJK words. Up to 8 words. " +
  "Best match first: more of the words, then a match in the title or file name, then more matching places, then the most recent. ";
const HEAD = "Search the notes and files you can see: notes by title and text; their attachments, and library files that you can read as a member or that a note you can see references from its own space, by file name";
const VARIANTS = [
  {
    name: "with collab, not configured",
    build: () => buildCollabTestApp(),
    description:
      `${HEAD}. The text inside files is not searched. ${SYNTAX}Each result shows its first 3 places. Read a note's place with read_note_section. ` +
      "Saved changes are usually searchable within seconds, but right after an upgrade older notes may match by title only for a while.",
  },
  {
    name: "with collab, configured",
    build: () => buildCollabTestApp({ config: configured }),
    description:
      `${HEAD} and extracted text. ${SYNTAX}Each result shows its first 3 places; for all of a file's, pass its \`id\` as \`file_id\`. Read a note's place with read_note_section, a file's with read_note_attachment. ` +
      "Saved changes are usually searchable within seconds (a file's text once extracted), but right after an upgrade older notes may match by title only for a while.",
  },
  {
    name: "without collab, not configured",
    build: () => buildTestApp(),
    description: `${HEAD}. The text inside files is not searched. ${SYNTAX}Each result shows its first 3 places.`,
  },
  {
    name: "without collab, configured",
    build: () => buildTestApp({ config: configured }),
    description: `${HEAD} and extracted text. ${SYNTAX}Each result shows its first 3 places; for all of a file's, pass its \`id\` as \`file_id\`. Read a file's place with read_note_attachment.`,
  },
] as const;

describe("four description variants", () => {
  for (const v of VARIANTS) {
    it(`${v.name}: the description is verbatim, and nothing names a tool or a field that isn't there`, async () => {
      const ctx = await v.build();
      const u = await seedUser(ctx.db);
      const { token } = await seedTokenForUser(ctx.db, u.id, "notes:read");
      const tools = (await mcpPost(ctx.app, rpc("tools/list"), { token })).json().result.tools as ListedTool[];
      const t = tools.find(x => x.name === "search_notes")!;
      const text = JSON.stringify(t);
      const isConfigured = v.name.endsWith(", configured");
      const hasCollab = v.name.startsWith("with collab");

      expect(t.description).toBe(v.description);
      expect(t.inputSchema.properties.keywords).toMatchObject({ enum: ["all", "any"], description: "`any` (default): as described above. `all`: every word must be there, as if each had a `+`." });
      expect(Object.keys(t.inputSchema.properties)).toEqual(["query", "keywords", "limit", ...(isConfigured ? ["file_id", "cursor"] : [])]);
      expect(Object.keys(t.outputSchema.properties).filter(k => k !== "unreadNotifications")).toEqual(["notes", "files", "totals", "incomplete", "message", ...(isConfigured ? ["nextCursor"] : [])]);
      const notePlace = t.outputSchema.properties.notes!.items!.properties!.matches!.items!.properties!;
      expect(notePlace.sectionId!.description).toBe(hasCollab ? "Pass to read_note_section." : "The section's id.");
      const file = t.outputSchema.properties.files!.items!.properties!;
      expect(Object.keys(file)).toEqual(["id", "source", "name", "noteId", "words", ...(isConfigured ? ["places", "matches"] : [])]);
      expect(file.id!.description).toBe(isConfigured ? "For read_note_attachment: `upload_id` of an `attachment`, `space_item_id` of a `library` file." : "The file's id.");
      expect(tools.some(x => x.name === "read_note_attachment")).toBe(isConfigured);
      if (!isConfigured) for (const banned of ["read_note_attachment", "space_item_id", "file_id", "extracted"]) expect(text).not.toContain(banned);
      if (!hasCollab) for (const banned of ["read_note_section", "outline", "seconds"]) expect(text).not.toContain(banned);
    });
  }
});

describe("the reply", () => {
  it("notes, attachments and library files are listed on their own, with how many places each has and the first three", async () => {
    const s = await person();
    const titled = await note(s.db, { ownerId: s.me }, "sigma report", "sigma one", "nothing", "sigma two", "sigma three", "sigma four");
    const other = await note(s.db, { ownerId: s.me }, "plain", "unrelated");
    const pdf = await attachment(s.db, other, s.me, { name: "scan.pdf", pages: ["sigma page one", "empty", "sigma page three"], source: "ocr" });
    const mine = await libraryFile(s.db, { ownerId: s.me }, { name: "sigma.pdf", pages: ["other text"] });

    const found = await s.find({ query: "SIGMA" });
    expect(Object.keys(found)).toEqual(["notes", "files", "totals"]);
    expect(found.totals).toEqual({ note: 1, attachment: 1, library: 1 });
    expect(ids(found.notes)).toEqual([titled]);
    expect(found.notes[0]).toMatchObject({ title: "sigma report", role: "owner", places: 4 });
    expect(found.notes[0]).not.toHaveProperty("words");
    expect(found.notes[0]!.matches).toEqual([
      { sectionId: "h0", label: "part 0", snippet: expect.stringContaining("sigma one") },
      { sectionId: "h2", label: "part 2", snippet: expect.stringContaining("sigma two") },
      { sectionId: "h3", label: "part 3", snippet: expect.stringContaining("sigma three") },
    ]);
    expect(found.files).toEqual([
      {
        id: pdf, source: "attachment", name: "scan.pdf", noteId: other, places: 2,
        matches: [{ sectionId: "p1", snippet: "sigma page one", machineRecognized: true }, { sectionId: "p3", snippet: "sigma page three", machineRecognized: true }],
      },
      { id: mine, source: "library", name: "sigma.pdf", places: 0, matches: [] },
    ]);
  });

  it("text above the first heading has no label; `limit` is per kind and `totals` counts the rest", async () => {
    const s = await person();
    for (let i = 0; i < 3; i += 1) await seedIndexedNote(s.db, { ownerId: s.me }, `kappa ${i}`, [{ id: "p", text: "kappa here" }]);
    for (let i = 0; i < 2; i += 1) await libraryFile(s.db, { ownerId: s.me }, { name: `kappa-${i}.pdf` });
    const found = await s.find({ query: "kappa", limit: 1 });
    expect([found.notes.length, found.files.length]).toEqual([1, 1]);
    expect(found.totals).toEqual({ note: 3, attachment: 0, library: 2 });
    expect(found.notes[0]!.matches).toEqual([{ sectionId: "_top", snippet: "kappa here" }]);
  });

  it("a file's name and label, and a snippet, are cut by their length as written in JSON", async () => {
    const s = await person();
    const quotes = (n: number) => '"'.repeat(n);
    const file = await seedLibraryFileWithText(s.db, { ownerId: s.me }, [{ number: 1, label: quotes(300), text: `${"\u0001".repeat(40)}longword tail` }], { fileName: `${quotes(196)}.pdf` });
    const f = (await s.find({ query: "longword" })).files[0]!;
    expect(f.id).toBe(file);
    expect(f.name.startsWith(quotes(90))).toBe(true);
    expect(JSON.stringify(f.name).length - 2).toBeLessThanOrEqual(200);
    expect(f.matches![0]!.label).toBe(quotes(100));
    expect(f.matches![0]!.snippet).toContain("longword tail");
    expect(JSON.stringify(f.matches![0]!.snippet).length - 2).toBeLessThanOrEqual(160);
  });

  it("the SDK's own client accepts a search, one file's places and a search that ran out of time", async () => {
    let slow = false;
    const s = await person({ hooks: { tuning: { groupMs: 300, minStatementMs: 20 }, beforeStatement: async (tx, step) => void (slow && step === "list" && (await tx.execute(sql`select pg_sleep(3)`))) } });
    const n = await note(s.db, { ownerId: s.me }, "plain", "sdkword in the note");
    const pdf = await attachment(s.db, n, s.me, { name: "sdkword.pdf", pages: ["sdkword and more", "sdkword"], source: "ocr" });
    const client = await sdkClient(s.app, s.token);
    try {
      await client.listTools();
      const found = async (args: Record<string, unknown>) => {
        const r = await client.callTool({ name: "search_notes", arguments: args });
        expect(r.isError, JSON.stringify(r.content)).toBeUndefined();
        return r.structuredContent as unknown as Found;
      };
      const all = await found({ query: "sdkword more" });
      expect(all.files[0]).toMatchObject({ id: pdf, words: ["sdkword", "more"], places: 2 });
      expect((await found({ query: "sdkword", file_id: pdf, limit: 1 })).nextCursor).toEqual(expect.any(String));
      const read = await client.callTool({ name: "read_note_attachment", arguments: { note_id: all.files[0]!.noteId, upload_id: pdf, section_id: all.files[0]!.matches![1]!.sectionId } });
      expect(read.structuredContent).toMatchObject({ part: { id: "p2", text: "sdkword" } });
      slow = true;
      expect((await found({ query: "sdkword" })).incomplete).toEqual(["note", "attachment", "library"]);
    } finally {
      await client.close();
    }
  });

  it("a note's sectionId reads that section with read_note_section, and its label is the outline's heading", async () => {
    const ctx = await buildCollabTestApp();
    const email = `m3-${randomUUID()}@example.com`;
    const u = await ctx.createUser({ email, password: PASSWORD });
    const { token } = await seedTokenForUser(ctx.db, u.id, "notes:read");
    const zeta = await ctx.createNote(u.id, "zeta host");
    const session = await ctx.loginAs(email, PASSWORD);
    const client = await seedContent(ctx, session, zeta.id, "# Alpha\n\nfoo zeta one\n\n# Beta\n\nbar\n\n# Gamma\n\nzeta two\n\n# Delta\n\nzeta three\n\n# Eps\n\nzeta four");
    client.disconnect();
    await waitIndexed(ctx.db, zeta.id, b => b.includes("zeta four"));
    const hit = (await search(ctx.app, token, { query: "ZETA" })).notes.find(h => h.id === zeta.id)!;
    expect(hit.places).toBe(4);
    expect(hit.matches.map(m => m.label)).toEqual(["Alpha", "Gamma", "Delta"]);
    const outline = (await call(ctx.app, token, "read_note_outline", { note_id: zeta.id })).sections as Array<{ sectionId: string; heading: string }>;
    for (const m of hit.matches) {
      expect(outline.find(o => o.sectionId === m.sectionId)?.heading).toBe(m.label);
      const sec = await call(ctx.app, token, "read_note_section", { note_id: zeta.id, section_id: m.sectionId });
      expect((sec.section as { markdown: string }).markdown.toLowerCase()).toContain("zeta");
    }
  });
});

describe("several words", () => {
  async function three() {
    const s = await person();
    const both = await note(s.db, { ownerId: s.me }, "Deploy runbook", "first copy the prod database");
    const one = await note(s.db, { ownerId: s.me }, "deploy only", "nothing else");
    const other = await note(s.db, { ownerId: s.me }, "c", "the prod server");
    return { ...s, both, one, other };
  }

  it("one of them is enough by default, the result with more of them comes first, and each says which it has", async () => {
    const s = await three();
    const found = await s.find({ query: "deploy prod" });
    expect(found.notes.map(n => [n.id, n.words])).toEqual([[s.both, ["deploy", "prod"]], [s.one, ["deploy"]], [s.other, ["prod"]]]);
    expect((await s.find({ query: "deploy prod", keywords: "any" })).notes).toEqual(found.notes);
  });

  it("keywords: all wants every one, just as a + before each; the syntax works in it too", async () => {
    const s = await three();
    const all = await s.find({ query: "deploy prod", keywords: "all" });
    expect(ids(all.notes)).toEqual([s.both]);
    expect(await s.find({ query: "+deploy +prod" })).toEqual(all);
    expect(ids((await s.find({ query: "deploy -prod", keywords: "all" })).notes)).toEqual([s.one]);
    expect(ids((await s.find({ query: "runbook OR server prod", keywords: "all" })).notes)).toEqual([s.both, s.other]);
    expect(ids((await s.find({ query: '"copy the prod" deploy', keywords: "all" })).notes)).toEqual([s.both]);
  });

  it("filetype: finds only files, so notes have no total, and aren't called incomplete", async () => {
    const s = await three();
    const pdf = await libraryFile(s.db, { ownerId: s.me }, { name: "deploy.pdf" });
    await libraryFile(s.db, { ownerId: s.me }, { name: "deploy.docx", mime: "application/vnd.openxmlformats-officedocument.wordprocessingml.document" });
    const found = await s.find({ query: "deploy filetype:pdf" });
    expect(found.notes).toEqual([]);
    expect(ids(found.files)).toEqual([pdf]);
    expect(found.totals).toEqual({ attachment: 0, library: 1 });
    expect(found).not.toHaveProperty("incomplete");
  });

  it("too many words, nothing to search for, only exclusions: invalid_body, without using up a search", async () => {
    const s = await person({ searches: 1 });
    expect(await s.refuse({ query: "a b c d e f g h i" })).toEqual({ code: "invalid_body", message: "The search text can have up to 8 words or phrases and 8 file types, the excluded ones included." });
    expect(await s.refuse({ query: "   " })).toEqual({ code: "invalid_body", message: "There is nothing to search for." });
    expect(await s.refuse({ query: "-mud" })).toEqual({ code: "invalid_body", message: "The search text only says what to leave out. Add a word to look for." });
    await s.find({ query: "a" });
    expect((await s.refuse({ query: "a" })).code).toBe("too_many_requests");
  });
});

describe("a search that gets no turn in time", () => {
  it("is too_many_requests, for everything and for one file", async () => {
    const s = await person();
    const mine = await libraryFile(s.db, { ownerId: s.me }, { pages: ["mud"] });
    const full = new SearchGate({ concurrency: 1, perUser: 1, waitMs: 50 });
    await full.acquire("someone else");
    vi.spyOn(s.app.searchGate, "acquire").mockImplementation((userId, o) => full.acquire(userId, o));
    for (const args of [{ query: "mud" }, { query: "mud", file_id: mine }]) {
      expect(await s.refuse(args)).toEqual({ code: "too_many_requests", message: "Too many searches right now. Wait a moment before searching again." });
    }
  });
});

describe("what a reader may see", () => {
  it("a library file is found by members of its library, and through a note of the same space, which `noteId` then names", async () => {
    const s = await person();
    const [alice, bob] = await Promise.all([seedUser(s.db), seedUser(s.db)]);
    const g = await seedGroup(s.db, "Team", [{ userId: s.me, role: "member" }]);
    const team = await libraryFile(s.db, { groupId: g.id }, { name: "crossword-team.pdf" });
    const shared = await note(s.db, { ownerId: alice.id }, "shared", "text");
    await seedShare(s.db, shared, s.me, "viewer");
    const through = await libraryFile(s.db, { ownerId: alice.id }, { name: "crossword-alice.pdf", pages: ["crossword"] });
    await referenceItem(s.db, shared, through);
    await libraryFile(s.db, { ownerId: alice.id }, { name: "crossword-unreferenced.pdf" });
    const foreign = await libraryFile(s.db, { ownerId: bob.id }, { name: "crossword-secret.pdf" });
    await referenceItem(s.db, shared, foreign);

    const found = await s.find({ query: "crossword" });
    expect(found.files.map(f => [f.id, f.noteId])).toEqual([[through, shared], [team, undefined]]);
    expect(found.totals!.library).toBe(2);
    expect(JSON.stringify(found)).not.toMatch(/secret|unreferenced/);
    for (const f of found.files) {
      const read = await mcpPost(s.app, rpc("tools/call", { name: "read_note_attachment", arguments: { space_item_id: f.id, ...(f.noteId === undefined ? {} : { note_id: f.noteId }) } }), { token: s.token });
      expect(read.json().result.structuredContent.code ?? "read", f.name).toBe(f.id === through ? "read" : "section_not_found");
    }
  });

  it("a member's file names a note that references it if they can see one, listed or searched alone", async () => {
    const s = await person();
    const alice = await seedUser(s.db);
    const g = await seedGroup(s.db, "Team", [{ userId: s.me, role: "member" }]);
    const file = (space: { ownerId: string } | { groupId: string }, name: string) => libraryFile(s.db, space, { name, pages: ["crossword"] });
    const cited = await file({ ownerId: s.me }, "cited.pdf");
    const inTeam = await file({ groupId: g.id }, "team.pdf");
    const unseen = await file({ ownerId: s.me }, "unseen.pdf");
    const loose = await file({ ownerId: s.me }, "loose.pdf");
    const citing = await note(s.db, { ownerId: s.me }, "citing", "text");
    const teamNote = await note(s.db, { groupId: g.id }, "team note", "text");
    await referenceItem(s.db, citing, cited);
    await referenceItem(s.db, teamNote, inTeam);
    await referenceItem(s.db, await note(s.db, { ownerId: alice.id }, "hidden", "text"), unseen);
    const expected: Array<[string, string | undefined]> = [[cited, citing], [inTeam, teamNote], [unseen, undefined], [loose, undefined]];
    const { files } = await s.find({ query: "crossword" });
    expect(new Map(files.map(f => [f.id, f.noteId]))).toEqual(new Map(expected));
    for (const [id, noteId] of expected) {
      expect((await s.find({ query: "crossword", file_id: id })).files.map(f => [f.id, f.noteId])).toEqual([[id, noteId]]);
    }
  });

  it("a file only a note lets the reader see can be searched alone, and names that note", async () => {
    const s = await person();
    const alice = await seedUser(s.db);
    const shared = await note(s.db, { ownerId: alice.id }, "shared", "text");
    await seedShare(s.db, shared, s.me, "viewer");
    const f = await libraryFile(s.db, { ownerId: alice.id }, { name: "a.pdf", pages: ["crossword"] });
    await referenceItem(s.db, shared, f);
    expect((await s.find({ query: "crossword", file_id: f })).files).toEqual([{ id: f, source: "library", name: "a.pdf", noteId: shared, matches: [{ sectionId: "p1", snippet: "crossword" }] }]);
  });

  it("without an extractor files are found by name only, and carry no places", async () => {
    const s = await person({ config: testConfig });
    const n = await note(s.db, { ownerId: s.me }, "kappa plain", "kappa body");
    const pdf = await attachment(s.db, n, s.me, { name: "kappa.pdf", pages: ["kappa and quokkaword"] });
    const found = await s.find({ query: "kappa" });
    expect(found.files).toEqual([{ id: pdf, source: "attachment", name: "kappa.pdf", noteId: n }]);
    expect(found).not.toHaveProperty("incomplete");
    expect(await s.find({ query: "quokkaword" })).toEqual({ notes: [], files: [], totals: { note: 0, attachment: 0, library: 0 } });
    const res = await mcpPost(s.app, rpc("tools/call", { name: "search_notes", arguments: { query: "kappa", file_id: pdf } }), { token: s.token });
    expect(res.json().result.content[0].text).toContain("Input validation error");
  });
});

describe("one file", () => {
  it("lists all its places, page by page, whichever kind it is", async () => {
    const s = await person();
    const n = await note(s.db, { ownerId: s.me }, "plain", "mud here");
    const pages = ["mud 1", "gravel", "mud 3", "mud 4", "rig 5", "mud 6"];
    const pdf = await attachment(s.db, n, s.me, { name: "a.pdf", pages });
    const mine = await libraryFile(s.db, { ownerId: s.me }, { name: "b.pdf", pages });
    for (const [id, about] of [[pdf, { source: "attachment", name: "a.pdf", noteId: n }], [mine, { source: "library", name: "b.pdf" }]] as const) {
      const first = await s.find({ query: "mud rig", file_id: id.toUpperCase(), limit: 3 });
      expect(first).toEqual({ notes: [], files: [{ id, ...about, matches: [{ sectionId: "p1", snippet: "mud 1" }, { sectionId: "p3", snippet: "mud 3" }, { sectionId: "p4", snippet: "mud 4" }] }], nextCursor: expect.any(String) });
      const second = await s.find({ query: "mud rig", file_id: id, limit: 3, cursor: first.nextCursor });
      expect(second.files[0]!.matches!.map(m => m.sectionId)).toEqual(["p5", "p6"]);
      expect(second.nextCursor).toBeNull();
    }
  });

  it("a file the reader may not see answers just as one that doesn't exist; so does a note's id", async () => {
    const s = await person();
    const bob = await seedUser(s.db);
    const theirs = await note(s.db, { ownerId: bob.id }, "theirs", "mud");
    const own = await note(s.db, { ownerId: s.me }, "own", "mud");
    const hidden = [await attachment(s.db, theirs, bob.id, { pages: ["mud"] }), await libraryFile(s.db, { ownerId: bob.id }, { pages: ["mud"] }), own, randomUUID()];
    for (const id of hidden) {
      expect(await s.refuse({ query: "mud", file_id: id })).toEqual({
        code: "not_found",
        message: "No file with that id. It may not exist, or it may not be one you can see. Take `file_id` from `files` in a search_notes result.",
      });
    }
  });

  it("a cursor without its file, or of another search, and a query with no word for the text are invalid_body, without using up a search", async () => {
    const s = await person({ searches: 2 });
    const mine = await libraryFile(s.db, { ownerId: s.me }, { name: "b.pdf", pages: ["mud", "mud"] });
    const { nextCursor } = await s.find({ query: "mud", file_id: mine, limit: 1 });
    expect(await s.refuse({ query: "mud", cursor: nextCursor })).toMatchObject({ code: "invalid_body", message: expect.stringContaining("the same `file_id`") });
    for (const args of [{ query: "rig", file_id: mine }, { query: "mud", file_id: randomUUID() }]) {
      expect(await s.refuse({ ...args, cursor: nextCursor })).toMatchObject({ code: "invalid_body", message: expect.stringContaining("belongs to another search") });
    }
    for (const query of ["intitle:mud", "filetype:pdf", "filetype:pdf -mud"]) {
      expect(await s.refuse({ query, file_id: mine }), query).toMatchObject({ code: "invalid_body", message: expect.stringContaining("needs a word to look for in the file's text") });
    }
    expect((await s.find({ query: "mud", file_id: mine, cursor: nextCursor })).files[0]!.matches).toEqual([{ sectionId: "p2", snippet: "mud" }]);
  });

  it("running out of time says so, and lists nothing", async () => {
    const s = await person({ hooks: { tuning: { groupMs: 200, minStatementMs: 20 }, beforeStatement: async (tx, step) => void (step === "places" && (await tx.execute(sql`select pg_sleep(3)`))) } });
    const mine = await libraryFile(s.db, { ownerId: s.me }, { pages: ["mud"] });
    expect(await s.find({ query: "mud", file_id: mine })).toEqual({
      notes: [], files: [], incomplete: ["library"],
      message: "This file was not fully searched. Don't conclude that nothing was found: send the same call again, or search it for longer or more specific words.",
    });
  });
});

describe("a kind that isn't fully searched", () => {
  const LAST = "There may be more matches than are listed. Don't conclude that nothing was found: search again, with longer or more specific words if you can.";
  async function scene(stop: (step: string, kind: SearchGroupKind) => "slow" | "fails" | undefined) {
    const s = await person({
      hooks: {
        tuning: { groupMs: 300, minStatementMs: 20 },
        beforeStatement: async (tx, step, kind) => {
          const how = stop(step, kind);
          if (how !== undefined) await tx.execute(how === "slow" ? sql`select pg_sleep(3)` : sql`select 1/0`);
        },
      },
    });
    const n = await note(s.db, { ownerId: s.me }, "plain", "mud here");
    const named = await attachment(s.db, n, s.me, { name: "mud.pdf", pages: ["other"] });
    await attachment(s.db, n, s.me, { name: "b.pdf", pages: ["mud"] });
    const mine = await libraryFile(s.db, { ownerId: s.me }, { name: "c.pdf", pages: ["mud"] });
    return { ...s, n, named, mine };
  }

  it("the text of attachments: those found by name are listed without places, and there is no total", async () => {
    const s = await scene((step, kind) => (kind === "attachment" && step === "list" ? "slow" : undefined));
    const found = await s.find({ query: "mud" });
    expect(ids(found.notes)).toEqual([s.n]);
    expect(found.files).toEqual([
      { id: s.named, source: "attachment", name: "mud.pdf", noteId: s.n, matches: [] },
      { id: s.mine, source: "library", name: "c.pdf", places: 1, matches: [{ sectionId: "p1", snippet: "mud" }] },
    ]);
    expect(found.totals).toEqual({ note: 1, library: 1 });
    expect(found.incomplete).toEqual(["attachment"]);
    expect(found.message).toBe(`Not fully searched: text inside attachments. The attachments listed match by file name only. ${LAST}`);
    expect((await s.find({ query: "mud -other" })).message).toBe(
      `Not fully searched: text inside attachments. The attachments listed match by file name only. Excluded words were looked for in their names only. ${LAST}`,
    );
  });

  it("with nothing listed the message doesn't say that anything was compared", async () => {
    const s = await scene((step, kind) => (kind === "attachment" && step === "list" ? "slow" : undefined));
    const found = await s.find({ query: "here" });
    expect(found.files).toEqual([]);
    expect(found.message).toBe(`Not fully searched: text inside attachments. ${LAST}`);
  });

  it("notes, and files whose names weren't compared either", async () => {
    const s = await scene((_step, kind) => (kind === "library" ? undefined : "slow"));
    const found = await s.find({ query: "mud" });
    expect(found.notes).toEqual([]);
    expect(ids(found.files)).toEqual([s.mine]);
    expect(found.totals).toEqual({ library: 1 });
    expect(found.incomplete).toEqual(["note", "attachment"]);
    expect(found.message).toBe(`Not fully searched: notes, attachments. ${LAST}`);
  });

  it("a kind that fails counts as one; when all fail the call does", async () => {
    let failing: SearchGroupKind[] = ["library"];
    const s = await scene((_step, kind) => (failing.includes(kind) ? "fails" : undefined));
    const found = await s.find({ query: "mud" });
    expect(found.incomplete).toEqual(["library"]);
    expect(found.message).toBe(`Not fully searched: library files. ${LAST}`);
    failing = ["note", "attachment", "library"];
    expect((await s.refuse({ query: "mud" })).code).toBe("internal");
  });
});
