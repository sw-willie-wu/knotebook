import { randomUUID } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { buildCollabTestApp, buildTestApp, testConfig } from "./helpers.js";
import type { Db } from "../src/db/index.js";
import { attachmentExtractions, attachmentSegments, noteReferences, noteSearchSections, spaceItems, uploads } from "../src/db/schema.js";
import { ATTACHMENT_SOURCE } from "../src/notes/search-source.js";
import { seedContent, seedTokenForUser } from "./editing-helpers.js";
import { seedNote, seedUser } from "./group-helpers.js";
import { mcpPost, rpc } from "./mcp-helpers.js";
import { seedIndexedNote, waitIndexed } from "./search-helpers.js";
import { referenceItem, seedLibraryFileWithText } from "./reference-text-helpers.js";

const PASSWORD = "correct-horse-battery";
const configured = { ...testConfig, extractor: { url: new URL("http://127.0.0.1:9"), secret: "s".repeat(40) } };
type Attachment = { uploadId: string; name: string; kind: string; number: number; label?: string; machineRecognized?: true };
type Match = { sectionId: string; heading: string; headingTruncated?: true; snippet: string; attachment?: Attachment; reference?: { itemId: string; name: string; kind?: string; number?: number; label?: string; machineRecognized?: true } };
type Hit = { id: string; matchedOn: string; matches: Match[] } & Record<string, unknown>;

async function call(app: FastifyInstance, token: string, name: string, args: unknown) {
  const res = await mcpPost(app, rpc("tools/call", { name, arguments: args }), { token });
  expect(res.statusCode).toBe(200);
  const result = res.json().result as { isError?: true; content: { text: string }[]; structuredContent: Record<string, unknown> };
  expect(result.isError).toBeUndefined();
  expect(result.content[0]!.text).toBe(JSON.stringify(result.structuredContent));
  return result.structuredContent;
}
const hitsOf = (p: Record<string, unknown>) => p.notes as Hit[];

type Described = { description?: string; properties?: Record<string, Described> };
type MatchSchema = { properties: Record<"sectionId" | "heading" | "headingTruncated" | "snippet" | "matchedTerms" | "reference" | "attachment", Described> };
type HitSchema = { properties: { matchedOn: Described; matchedTerms: Described; matches: Described & { items: MatchSchema } } };
interface ListedTool {
  name: string;
  description: string;
  inputSchema: { properties: { query: Described; keywords: Described & { enum: string[] } } };
  outputSchema: { properties: { notes: { items: HitSchema }; matchesTruncated: Described } };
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

async function toolsList(app: FastifyInstance, token: string) {
  const res = await mcpPost(app, rpc("tools/list"), { token });
  expect(res.statusCode).toBe(200);
  return { body: res.body, tools: res.json().result.tools as ListedTool[] };
}

const HEAD =
  "Find notes among the ones you can see by text in their title or body. Matching is case-insensitive and literal. Separate keywords with spaces (there is no word segmentation, so CJK keywords need spaces too) and put a phrase in double quotes; up to 8 keywords. By default a note must contain every keyword, each in its title or body; set `keywords` to `any` to match any of them. Notes whose title matches come first — exact titles, then titles that start with your text, then the rest — then notes that match only in the body; with several keywords, notes containing more of them come first. ";
const SCOPE_UNCONFIGURED = "Also matches the names of library files the note references in its own space; such a match counts as a body match. Attachments are not searched. ";
const SCOPE_CONFIGURED =
  "Also searches the text extracted from the note's attachments, and the extracted text and names of the library files it references in its own space; such a match counts as a body match. Read a match in an attachment's or a referenced file's text with read_note_attachment. ";
const REFERENCE_CONFIGURED =
  "The referenced library file. With `kind`, the match is in that part of the file's text: pass `itemId` to read_note_attachment as `space_item_id`. Without `kind`, only its name matched (`_refs`). Tell files apart by `itemId`: `name` can differ.";
const VARIANTS = [
  {
    name: "with collab, not configured",
    build: () => buildCollabTestApp(),
    description:
      HEAD + SCOPE_UNCONFIGURED +
      "A body match lists up to 3 matches, those containing the most keywords first, then sections in document order, then referenced file names, each with an excerpt near the first hit; pass a note section's `sectionId` to read_note_section. `matches` can be empty for a body match; read the note's outline then. Saved changes are usually searchable within seconds, but right after an upgrade older notes may match by title only for a while.",
    sectionId: "For a note section, pass this to read_note_section. `_refs`: a referenced library file's name matched; list_note_references lists them.",
    heading: "The section's heading, cut at 200 characters as written in JSON. Empty for `_top` and `_refs`.",
    matchedOn: "Whether your text was found in the title, the body, or both (a referenced file name counts as the body).",
  },
  {
    name: "with collab, configured",
    build: () => buildCollabTestApp({ config: configured }),
    description:
      HEAD + SCOPE_CONFIGURED +
      "A body match lists up to 3 matches, those containing the most keywords first, then sections in document order, then attachments, then referenced files' text, then referenced file names, each with an excerpt near the first hit; pass a note section's `sectionId` to read_note_section. `matches` can be empty for a body match; read the note's outline then. Saved changes are usually searchable within seconds (a file's text once extracted), but right after an upgrade older notes may match by title only for a while.",
    sectionId: "For a note section, pass this to read_note_section; with `attachment`, or `reference` that has `kind`, pass it to read_note_attachment as `section_id`. `_refs`: a referenced library file's name matched; list_note_references lists them.",
    heading: "The section's heading or a file part's label, cut at 200 characters as written in JSON. Empty for `_top`, `_refs` and an unlabelled part.",
    matchedOn: "Whether your text was found in the title, the body, or both (a referenced file name or text, or an attachment's text, counts as the body).",
  },
  {
    name: "without collab, not configured",
    build: () => buildTestApp(),
    description:
      HEAD + SCOPE_UNCONFIGURED +
      "A body match lists up to 3 matches, those containing the most keywords first, then sections in document order, then referenced file names, each with an excerpt near the first hit; `matches` can be empty for a body match.",
    sectionId: "For a note section, the section's id. `_refs`: a referenced library file's name matched; list_note_references lists them.",
    heading: "The section's heading, cut at 200 characters as written in JSON. Empty for `_top` and `_refs`.",
    matchedOn: "Whether your text was found in the title, the body, or both (a referenced file name counts as the body).",
  },
  {
    name: "without collab, configured",
    build: () => buildTestApp({ config: configured }),
    description:
      HEAD + SCOPE_CONFIGURED +
      "A body match lists up to 3 matches, those containing the most keywords first, then sections in document order, then attachments, then referenced files' text, then referenced file names, each with an excerpt near the first hit; `matches` can be empty for a body match.",
    sectionId: "For a note section, the section's id; with `attachment`, or `reference` that has `kind`, pass it to read_note_attachment as `section_id`. `_refs`: a referenced library file's name matched; list_note_references lists them.",
    heading: "The section's heading or a file part's label, cut at 200 characters as written in JSON. Empty for `_top`, `_refs` and an unlabelled part.",
    matchedOn: "Whether your text was found in the title, the body, or both (a referenced file name or text, or an attachment's text, counts as the body).",
  },
] as const;

describe("four description variants", () => {
  for (const v of VARIANTS) {
    it(`${v.name}: description and every match field's description are verbatim`, async () => {
      const ctx = await v.build();
      const u = await seedUser(ctx.db);
      const { token } = await seedTokenForUser(ctx.db, u.id, "notes:read");
      const { tools } = await toolsList(ctx.app, token);
      const t = tools.find(x => x.name === "search_notes")!;
      const schemaText = JSON.stringify(t);
      const isConfigured = v.name.endsWith(", configured");
      const hasCollab = v.name.startsWith("with collab");

      expect(t.description).toBe(v.description);
      expect(t.description.startsWith("Find notes among the ones you can see by text in their title or body. ")).toBe(true);
      expect(t.description).toContain("counts as a body match");
      expect(t.description).not.toContain("pass a `sectionId` to read_note_section");
      expect(t.inputSchema.properties.query.description).toBe("Keywords to look for in note titles and body text, separated by spaces; a phrase in double quotes is one keyword. Matched literally — `%` and `_` are not wildcards.");
      expect(t.inputSchema.properties.keywords).toMatchObject({ enum: ["all", "any"], description: "`all` (default): a note must contain every keyword. `any`: at least one, notes with more keywords first." });

      const item = t.outputSchema.properties.notes.items.properties;
      const match = item.matches.items.properties;
      expect(match.sectionId.description).toBe(v.sectionId);
      expect(match.sectionId.description!.startsWith("For a note section")).toBe(true);
      expect(match.heading.description).toBe(v.heading);
      expect(match.headingTruncated.description).toBe("Present only when `heading` was cut.");
      expect(match.snippet.description).toBe("An excerpt near the first hit, cut at 160 characters as written in JSON.");
      expect(match.matchedTerms.description).toBe("Only with several keywords: the ones this match contains.");
      if (isConfigured) {
        expect(match.reference.description).toBe(REFERENCE_CONFIGURED);
        expect(Object.keys(match.reference.properties!)).toEqual(["itemId", "name", "kind", "number", "label", "machineRecognized"]);
        expect(match.reference.properties!.machineRecognized!.description).toBe("Recognised by OCR; may contain errors.");
      } else {
        expect(match.reference.description).toBe("For `_refs`: the referenced library file.");
        expect(Object.keys(match.reference.properties!)).toEqual(["itemId", "name"]);
        expect(schemaText).not.toContain("space_item_id");
      }
      expect(item.matchedOn.description).toBe(v.matchedOn);
      expect(item.matches.description).toBe("Up to 3 places that contain your text, in the order the tool description gives. Empty when `matchedOn` is `title`, and can be empty for a body match.");
      expect(item.matchedTerms.description).toBe("Only with several keywords: the ones this note contains, in its title or body.");
      expect(t.outputSchema.properties.matchesTruncated.description).toBe("Present when some matches were left out to keep this reply small. Ask for fewer notes with `limit`.");
      for (const old of ["Pass this to read_note_section.", "The section's id."]) expect(match.sectionId.description!.startsWith(old)).toBe(false);

      if (isConfigured) {
        expect(t.description).not.toContain("Attachments are not searched.");
        expect(match.attachment.description).toBe("For a match in an attachment.");
        expect(Object.keys(match.attachment.properties!)).toEqual(["uploadId", "name", "kind", "number", "label", "machineRecognized"]);
        expect(match.attachment.properties!.machineRecognized!.description).toBe("Recognised by OCR; may contain errors.");
        expect(tools.some(x => x.name === "read_note_attachment")).toBe(true);
      } else {
        expect(t.description).toContain("Attachments are not searched.");
        expect(match.attachment).toBeUndefined();
        expect(schemaText).not.toContain("read_note_attachment");
        expect(schemaText).not.toContain("attachment's");
      }
      if (!hasCollab) for (const banned of ["read_note_section", "outline", "seconds"]) expect(schemaText).not.toContain(banned);
    });
  }
});

describe("MCP layer", () => {
  it("matchedOn takes three values; with title the matches is empty; top-level keys are exactly notes and truncated, with no cursor / top-level matchedOn", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const { token } = await seedTokenForUser(db, u.id, "notes:read");
    const title = await seedNote(db, { ownerId: u.id }, { title: "sigma only title" });
    const both = await seedIndexedNote(db, { ownerId: u.id }, "sigma both", [{ id: "p", text: "sigma in body" }]);
    const body = await seedIndexedNote(db, { ownerId: u.id }, "unrelated", [{ id: "p", text: "and sigma here" }]);
    const p = await call(app, token, "search_notes", { query: "sigma" });
    expect(Object.keys(p).sort()).toEqual(["notes", "truncated"]);
    const byId = new Map(hitsOf(p).map(h => [h.id, h]));
    expect(byId.get(title.id)).toMatchObject({ matchedOn: "title", matches: [] });
    expect(byId.get(both.id)!.matchedOn).toBe("both");
    expect(byId.get(both.id)!.matches).toHaveLength(1);
    expect(byId.get(body.id)!.matchedOn).toBe("body");
    expect(hitsOf(p).map(h => h.id).at(-1)).toBe(body.id);
    expect(JSON.stringify(p)).not.toMatch(/"(next)?[cC]ursor"/);
  });
});

describe("matches connect to read_note_section", () => {
  it("at most 3, in document order; the sectionId can be read and contains the matched word; the heading equals the outline's for the same section", async () => {
    const ctx = await buildCollabTestApp();
    const email = `m3-${randomUUID()}@example.com`;
    const u = await ctx.createUser({ email, password: PASSWORD });
    const { token } = await seedTokenForUser(ctx.db, u.id, "notes:read");
    const note = await ctx.createNote(u.id, "zeta host");
    const session = await ctx.loginAs(email, PASSWORD);
    const client = await seedContent(ctx, session, note.id, "# Alpha\n\nfoo zeta one\n\n# Beta\n\nbar\n\n# Gamma\n\nzeta two\n\n# Delta\n\nzeta three\n\n# Eps\n\nzeta four");
    client.disconnect();
    await waitIndexed(ctx.db, note.id, b => b.includes("zeta four"));
    const hit = hitsOf(await call(ctx.app, token, "search_notes", { query: "ZETA" })).find(h => h.id === note.id)!;
    expect(hit.matchedOn).toBe("both");
    expect(hit.matches.map(m => m.heading)).toEqual(["Alpha", "Gamma", "Delta"]);
    const outline = (await call(ctx.app, token, "read_note_outline", { note_id: note.id })).sections as Array<{ sectionId: string; heading: string }>;
    for (const m of hit.matches) {
      expect(outline.find(o => o.sectionId === m.sectionId)?.heading).toBe(m.heading);
      const sec = await call(ctx.app, token, "read_note_section", { note_id: note.id, section_id: m.sectionId });
      expect((sec.section as { markdown: string }).markdown.toLowerCase()).toContain("zeta");
      expect(m.snippet.toLowerCase()).toContain("zeta");
    }
  });
});

describe("end to end", () => {
  it("40 U+0001 as the prefix + a match -> the excerpt contains the whole match, at most 160 after escaping", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const { token } = await seedTokenForUser(db, u.id, "notes:read");
    const n = await seedIndexedNote(db, { ownerId: u.id }, "c0", [{ id: "p", text: `${"\u0001".repeat(40)}zeta tail` }]);
    const m = hitsOf(await call(app, token, "search_notes", { query: "zeta" })).find(h => h.id === n.id)!.matches[0]!;
    expect(m.snippet).toContain("zeta tail");
    expect(JSON.stringify(m.snippet).length - 2).toBeLessThanOrEqual(160);
  });
});

describe("#399 several keywords", () => {
  async function callError(app: FastifyInstance, token: string, args: unknown) {
    const res = await mcpPost(app, rpc("tools/call", { name: "search_notes", arguments: args }), { token });
    expect(res.statusCode).toBe(200);
    return res.json().result as { isError?: true; structuredContent: { code: string; message: string } };
  }

  it("all by default; matchedTerms on notes and sections only for several keywords; one keyword keeps the old reply shape", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const { token } = await seedTokenForUser(db, u.id, "notes:read");
    const both = await seedIndexedNote(db, { ownerId: u.id }, "Deploy runbook", [{ id: "p", text: "first copy the prod database" }]);
    await seedIndexedNote(db, { ownerId: u.id }, "deploy only", [{ id: "p", text: "nothing else" }]);
    const p = await call(app, token, "search_notes", { query: "deploy prod" });
    const hits = hitsOf(p);
    expect(hits.map(h => h.id)).toEqual([both.id]);
    expect(hits[0]).toMatchObject({ matchedOn: "both", matchedTerms: ["deploy", "prod"] });
    expect(hits[0]!.matches).toEqual([{ sectionId: "_top", heading: "", snippet: "first copy the prod database", matchedTerms: ["prod"] }]);

    const single = hitsOf(await call(app, token, "search_notes", { query: "prod" }));
    expect(single[0]).not.toHaveProperty("matchedTerms");
    expect(single[0]!.matches[0]).not.toHaveProperty("matchedTerms");
  });

  it("keywords: any returns notes with any keyword, more keywords first; a quoted phrase is one keyword", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const { token } = await seedTokenForUser(db, u.id, "notes:read");
    const two = await seedIndexedNote(db, { ownerId: u.id }, "a", [{ id: "p", text: "release notes and rollback" }]);
    const one = await seedIndexedNote(db, { ownerId: u.id }, "b", [{ id: "p", text: "rollback only" }]);
    await seedIndexedNote(db, { ownerId: u.id }, "c", [{ id: "p", text: "release of the notes" }]);
    const p = await call(app, token, "search_notes", { query: '"release notes" rollback', keywords: "any" });
    expect(hitsOf(p).map(h => [h.id, h.matchedTerms])).toEqual([[two.id, ["release notes", "rollback"]], [one.id, ["rollback"]]]);
  });

  it("over 8 keywords or nothing to search -> invalid_body, before the rate limiter", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const { token } = await seedTokenForUser(db, u.id, "notes:read");
    for (const query of ["a b c d e f g h i", "   "]) {
      const r = await callError(app, token, { query });
      expect(r.isError).toBe(true);
      expect(r.structuredContent).toEqual({ code: "invalid_body", message: "Give 1 to 8 keywords: separate them with spaces, or put a phrase in double quotes." });
    }
  });
});

describe("attachment and reference matches (#664)", () => {
  async function seedAttachment(
    db: Db,
    noteId: string,
    seg: { text: string; label?: string; source?: "text_layer" | "ocr"; number?: number },
    fileName = "report.pdf",
  ): Promise<string> {
    const [u] = await db.insert(uploads).values({ noteId, mime: "application/pdf", size: 1000, fileName }).returning({ id: uploads.id });
    const uploadId = u!.id;
    const number = seg.number ?? 2;
    await db.insert(attachmentExtractions).values({ uploadId, status: "done", extractorVersion: 1, flavor: "standard", toolRelease: "0.22.0", extractedAt: new Date() });
    await db.insert(attachmentSegments).values({ uploadId, ord: 0, kind: "page", number, label: seg.label ?? "", format: "text", source: seg.source ?? "text_layer", text: seg.text });
    await db.insert(noteSearchSections).values({ noteId, sourceKind: ATTACHMENT_SOURCE, sourceId: uploadId, sectionId: `p${number}`, ord: 0, heading: seg.label ?? "", body: seg.text });
    return uploadId;
  }

  async function seedReference(db: Db, noteId: string, space: { ownerId: string } | { groupId: string }, fileName: string): Promise<string> {
    const [i] = await db.insert(spaceItems).values({ ...space, kind: "file", fileName, mime: "application/pdf", size: 10 }).returning({ id: spaceItems.id });
    await db.insert(noteReferences).values({ noteId, targetItemId: i!.id });
    return i!.id;
  }

  /** Every field a match carries must be declared in this server's output schema, or a client drops or rejects it. */
  async function expectDeclared(app: FastifyInstance, token: string, matches: Match[]): Promise<void> {
    const t = (await toolsList(app, token)).tools.find(x => x.name === "search_notes")!;
    const declared = t.outputSchema.properties.notes.items.properties.matches.items.properties;
    for (const m of matches) {
      for (const key of Object.keys(m)) expect(Object.keys(declared), key).toContain(key);
      for (const nested of ["attachment", "reference"] as const) {
        const value = m[nested];
        if (value !== undefined) for (const key of Object.keys(value)) expect(Object.keys(declared[nested].properties!), `${nested}.${key}`).toContain(key);
      }
    }
  }

  it("configured: an attachment hit carries attachment, and its uploadId and sectionId read that part with read_note_attachment", async () => {
    const { app, db } = await buildTestApp({ config: configured });
    const u = await seedUser(db);
    const { token } = await seedTokenForUser(db, u.id, "notes:read");
    const n = await seedIndexedNote(db, { ownerId: u.id }, "plain", [{ id: "p", text: "nothing here" }]);
    const scan = await seedAttachment(db, n.id, { text: "scanned quokkaword text", source: "ocr", label: "Cover", number: 3 });
    const hit = hitsOf(await call(app, token, "search_notes", { query: "quokkaword" })).find(h => h.id === n.id)!;
    expect(hit.matchedOn).toBe("body");
    const m = hit.matches[0]!;
    expect(m).toMatchObject({ sectionId: "p3", heading: "Cover" });
    expect(m.snippet).toContain("quokkaword");
    expect(m.attachment).toEqual({ uploadId: scan, name: "report.pdf", kind: "page", number: 3, label: "Cover", machineRecognized: true });
    expect(m).not.toHaveProperty("reference");
    await expectDeclared(app, token, hit.matches);

    const read = await call(app, token, "read_note_attachment", { note_id: n.id, upload_id: m.attachment!.uploadId, section_id: m.sectionId });
    expect(read.part).toMatchObject({ id: "p3", machineRecognized: true, text: "scanned quokkaword text" });

    const layer = await seedAttachment(db, n.id, { text: "typed zebraword text", number: 1 });
    const t = hitsOf(await call(app, token, "search_notes", { query: "zebraword" })).find(h => h.id === n.id)!.matches[0]!;
    expect(t.attachment).toEqual({ uploadId: layer, name: "report.pdf", kind: "page", number: 1 });
  });

  it("configured: an attachment's name and label are cut at 200 characters as written in JSON", async () => {
    const { app, db } = await buildTestApp({ config: configured });
    const u = await seedUser(db);
    const { token } = await seedTokenForUser(db, u.id, "notes:read");
    const n = await seedIndexedNote(db, { ownerId: u.id }, "plain", [{ id: "p", text: "nothing here" }]);
    await seedAttachment(db, n.id, { text: "longlabelword", label: '"'.repeat(300) }, `${'"'.repeat(196)}.pdf`);
    const m = hitsOf(await call(app, token, "search_notes", { query: "longlabelword" })).find(h => h.id === n.id)!.matches[0]!;
    expect(m.heading).toBe('"'.repeat(100));
    expect(m.headingTruncated).toBe(true);
    expect(m.attachment!.label).toBe('"'.repeat(100));
    expect(JSON.stringify(m.attachment!.name).length - 2).toBeLessThanOrEqual(200);
    expect(m.attachment!.name.startsWith('"'.repeat(90))).toBe(true);
  });

  it("not configured: no attachment field, and a word only in an attachment is not a hit", async () => {
    const { app, db } = await buildTestApp();
    const u = await seedUser(db);
    const { token } = await seedTokenForUser(db, u.id, "notes:read");
    const n = await seedIndexedNote(db, { ownerId: u.id }, "kappa plain", [{ id: "p", text: "kappa body" }]);
    await seedAttachment(db, n.id, { text: "kappa and quokkaword" });
    expect(hitsOf(await call(app, token, "search_notes", { query: "quokkaword" }))).toEqual([]);
    const hit = hitsOf(await call(app, token, "search_notes", { query: "kappa" })).find(h => h.id === n.id)!;
    expect(hit.matches.length).toBeGreaterThan(0);
    for (const m of hit.matches) expect(m).not.toHaveProperty("attachment");
    await expectDeclared(app, token, hit.matches);
  });

  it("reference hit in both: sectionId _refs, empty heading, reference with the itemId list_note_references gives", async () => {
    for (const config of [testConfig, configured]) {
      const { app, db } = await buildTestApp({ config });
      const u = await seedUser(db);
      const { token } = await seedTokenForUser(db, u.id, "notes:read");
      const n = await seedIndexedNote(db, { ownerId: u.id }, "plain", [{ id: "p", text: "nothing here" }]);
      const item = await seedReference(db, n.id, { ownerId: u.id }, "Quarterly Refword.pdf");
      const hit = hitsOf(await call(app, token, "search_notes", { query: "refword" })).find(h => h.id === n.id)!;
      expect(hit.matchedOn).toBe("body");
      expect(hit.matches).toEqual([{ sectionId: "_refs", heading: "", snippet: "Quarterly Refword.pdf", reference: { itemId: item, name: "Quarterly Refword.pdf" } }]);
      await expectDeclared(app, token, hit.matches);
      const refs = (await call(app, token, "list_note_references", { note_id: n.id })).references as Array<{ itemId?: string }>;
      expect(refs.map(r => r.itemId)).toContain(item);
    }
  });

  it("#712 configured: a referenced file part with the same section id as a note section is a separate match that carries the file, its part and label", async () => {
    const { app, db } = await buildTestApp({ config: configured });
    const u = await seedUser(db);
    const { token } = await seedTokenForUser(db, u.id, "notes:read");
    const n = await seedIndexedNote(db, { ownerId: u.id }, "plain", [{ id: "p1", type: "heading", text: "Intro" }, { id: "x", text: "collideword in the note" }]);
    const item = await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, label: "Chapter 1", text: "collideword in the file", source: "ocr" }], { fileName: "c.pdf" });
    const nameless = await seedLibraryFileWithText(db, { ownerId: u.id }, [{ kind: "sheet", number: 3, text: "collideword in a sheet" }], { fileName: null });
    await referenceItem(db, n.id, item);
    await referenceItem(db, n.id, nameless);
    const hit = hitsOf(await call(app, token, "search_notes", { query: "collideword" })).find(h => h.id === n.id)!;
    expect(hit.matches[0]).toEqual({ sectionId: "p1", heading: "Intro", snippet: expect.stringContaining("in the note") });
    expect(hit.matches.slice(1).sort((x, y) => (x.reference!.itemId < y.reference!.itemId ? -1 : 1))).toEqual(
      [
        { sectionId: "p1", heading: "Chapter 1", snippet: expect.stringContaining("in the file"), reference: { itemId: item, name: "c.pdf", kind: "page", number: 1, label: "Chapter 1", machineRecognized: true } },
        { sectionId: "sh3", heading: "", snippet: expect.stringContaining("in a sheet"), reference: { itemId: nameless, name: `${nameless}.pdf`, kind: "sheet", number: 3 } },
      ].sort((x, y) => (x.reference.itemId < y.reference.itemId ? -1 : 1)),
    );
    await expectDeclared(app, token, hit.matches);
  });

  it("#712 configured: a referenced file part's name and label are cut at 200 characters as written in JSON", async () => {
    const { app, db } = await buildTestApp({ config: configured });
    const u = await seedUser(db);
    const { token } = await seedTokenForUser(db, u.id, "notes:read");
    const n = await seedIndexedNote(db, { ownerId: u.id }, "plain", [{ id: "p", text: "nothing here" }]);
    await referenceItem(db, n.id, await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, label: '"'.repeat(300), text: "longrefword" }], { fileName: `${'"'.repeat(196)}.pdf` }));
    const m = hitsOf(await call(app, token, "search_notes", { query: "longrefword" })).find(h => h.id === n.id)!.matches[0]!;
    expect(m.heading).toBe('"'.repeat(100));
    expect(m.headingTruncated).toBe(true);
    expect(m.reference!.label).toBe('"'.repeat(100));
    expect(JSON.stringify(m.reference!.name).length - 2).toBeLessThanOrEqual(200);
    expect(m.reference!.name.startsWith('"'.repeat(90))).toBe(true);
  });

  it("#712 configured: the SDK's own client accepts a search_notes reply with a referenced file's text match", async () => {
    const { app, db } = await buildTestApp({ config: configured });
    const u = await seedUser(db);
    const { token } = await seedTokenForUser(db, u.id, "notes:read");
    const n = await seedIndexedNote(db, { ownerId: u.id }, "plain", [{ id: "p", text: "nothing here" }]);
    const item = await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 2, label: "Scan", text: "sdkclientword on a page", source: "ocr" }], { fileName: "s.pdf" });
    await referenceItem(db, n.id, item);
    const client = await sdkClient(app, token);
    try {
      await client.listTools();
      const r = await client.callTool({ name: "search_notes", arguments: { query: "sdkclientword" } });
      expect(r.isError).toBeUndefined();
      const hit = (r.structuredContent as { notes: Hit[] }).notes.find(h => h.id === n.id)!;
      expect(hit.matchedOn).toBe("body");
      expect(hit.matches[0]!.reference).toEqual({ itemId: item, name: "s.pdf", kind: "page", number: 2, label: "Scan", machineRecognized: true });
      const read = await client.callTool({ name: "read_note_attachment", arguments: { note_id: n.id, space_item_id: hit.matches[0]!.reference!.itemId, section_id: hit.matches[0]!.sectionId } });
      expect((read.structuredContent as { part: { text: string } }).part.text).toBe("sdkclientword on a page");

      const named = await seedLibraryFileWithText(db, { ownerId: u.id }, [{ number: 1, text: "opening text" }, { number: 2, text: "later text" }], { fileName: "sdknameword.pdf" });
      await referenceItem(db, n.id, named);
      const byName = await client.callTool({ name: "search_notes", arguments: { query: "sdknameword" } });
      const nameMatch = (byName.structuredContent as { notes: Hit[] }).notes.find(h => h.id === n.id)!.matches[0]!;
      expect(nameMatch).toMatchObject({ sectionId: "_refs", reference: { itemId: named, name: "sdknameword.pdf" } });
      expect("kind" in nameMatch.reference!).toBe(false);
      const first = await client.callTool({ name: "read_note_attachment", arguments: { note_id: n.id, space_item_id: nameMatch.reference!.itemId } });
      expect(first.structuredContent).toMatchObject({ attachment: { spaceItemId: named, name: "sdknameword.pdf" }, part: { id: "p1", text: "opening text" }, nextSectionId: "p2" });
    } finally {
      await client.close();
    }
  });

  it("a cross-space reference never appears in matches of a note that matches otherwise", async () => {
    const { app, db } = await buildTestApp({ config: configured });
    const [u, bob] = await Promise.all([seedUser(db), seedUser(db)]);
    const { token } = await seedTokenForUser(db, u.id, "notes:read");
    const n = await seedIndexedNote(db, { ownerId: u.id }, "plain", [{ id: "p", text: "a crossword here" }]);
    await seedReference(db, n.id, { ownerId: bob.id }, "crossword-secret.pdf");
    await seedReference(db, n.id, { ownerId: u.id }, "crossword-own.pdf");
    const hit = hitsOf(await call(app, token, "search_notes", { query: "crossword" })).find(h => h.id === n.id)!;
    const names = hit.matches.map(m => m.reference?.name);
    expect(names).toContain("crossword-own.pdf");
    expect(names).not.toContain("crossword-secret.pdf");
    expect(JSON.stringify(hit)).not.toContain("crossword-secret");
  });
});
