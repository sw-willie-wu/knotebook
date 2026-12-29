/** #779: what the chat's reads and refusals say about a section must let edit_notes replace it, on real notes and with the real planner. */
import { randomUUID } from "node:crypto";
import { beforeAll, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { DEFAULT_KNOWLEDGE_FIELD_VIEW } from "@knotebook/shared";
import { createChatToolExecutor } from "../src/ai/chat/executor.js";
import { ReadFingerprints } from "../src/ai/chat/read-fingerprints.js";
import { EDIT_NOTES_MAX, EDIT_PLACES_MAX, editNotesTool, type EditPlanner } from "../src/ai/edits/tool.js";
import { noopCollabHooks } from "../src/collab/hooks.js";
import { publicUrlIssuer } from "../src/config.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { buildMcpToolCtx } from "../src/mcp/session-ctx.js";
import { docAsk, loadNoteDoc } from "../src/notes/editing/read.js";
import { NoteWriteService } from "../src/notes/editing/write-service.js";
import { visibleNoteTargets } from "../src/notes/editing/candidates.js";
import { seedGroup, seedNote, seedShare, seedUser } from "./group-helpers.js";
import { buildCollabTestApp, freshLimiters, testConfig, testEditingRuntime, type CollabTestCtx } from "./helpers.js";
import { seedIndexedNote } from "./search-helpers.js";
import type { Blk } from "./search-doc.js";

const LONG = "h3cccccccc";
const BLOCKS: Blk[] = [
  { id: "h1aaaaaaaa", type: "heading", level: 2, text: "First" },
  { id: "p1", text: "Body of the first section." },
  { id: "h2bbbbbbbb", type: "heading", level: 2, text: "Second" },
  { id: "p2", text: "Same words." },
  { id: "p3", text: "Same words." },
  { id: LONG, type: "heading", level: 2, text: "Third" },
  { id: "p4", text: "long ".repeat(1_200).trim() },
];

let ctx: CollabTestCtx;
beforeAll(async () => {
  ctx = await buildCollabTestApp();
});

async function question(role: "owner" | "editor" | "viewer" | "none" | "member", blocks = BLOCKS) {
  const [owner, asker] = [await seedUser(ctx.db), await seedUser(ctx.db)];
  const group = role === "member" ? await seedGroup(ctx.db, "Team", [{ userId: owner.id, role: "admin" }, { userId: asker.id, role: "member" }]) : null;
  const note = await seedIndexedNote(ctx.db, group !== null ? { groupId: group.id } : { ownerId: role === "owner" ? asker.id : owner.id }, "Secret title", blocks);
  if (role === "editor" || role === "viewer") await seedShare(ctx.db, note.id, asker.id, role);
  const roomy = () => new FixedWindowLimiter({ limit: 1_000, windowMs: 60_000 });
  const mcp = buildMcpToolCtx(
    ctx.app,
    {
      db: ctx.db, config: testConfig, collab: ctx.collab, editing: testEditingRuntime,
      limiters: { ...freshLimiters(), contentRead: roomy(), edit: roomy(), tokenWrite: roomy(), search: roomy(), upload: roomy(), folder: roomy(), comment: roomy() },
      writes: new NoteWriteService({ db: ctx.db, collab: ctx.collab, editing: testEditingRuntime, versions: ctx.collab.versions }),
      collabHooks: noopCollabHooks, uploadsDir: ctx.uploadsDir, storageLockTimeoutMs: 5_000, versions: ctx.collab.versions,
    },
    publicUrlIssuer(testConfig.publicUrl),
    { log: ctx.app.log, userId: asker.id, userHandle: asker.handle, tokenId: null, authKind: "session", tokenScope: null },
  );
  const readFingerprints = new ReadFingerprints();
  const executor = createChatToolExecutor({ ctx: mcp, limits: { searchLimit: 5, listNotesLimit: 5, listChars: 40_000 }, hasExtractor: false, conversationId: randomUUID(), scope: null, itemIds: new Set(), readFingerprints });
  const plan: EditPlanner = async (noteId, edits, groupId) => {
    const { doc } = await loadNoteDoc({ db: ctx.db, collab: ctx.collab }, noteId);
    const r = await testEditingRuntime.runDoc(asker.id, { kind: "editPlan", state: Y.encodeStateAsUpdate(doc), owner: asker.id, edits, groupId, candidates: await visibleNoteTargets(ctx.db, asker.id), siteOrigin: "http://localhost", budgetMs: 60_000, fields: DEFAULT_KNOWLEDGE_FIELD_VIEW }, { ask: docAsk(ctx.db, asker.id) });
    return r === "too_complex" ? { ok: false, code: "too_complex" } : r;
  };
  const tool = editNotesTool({ ctx: mcp, scope: null, readFingerprints, maxNotes: EDIT_NOTES_MAX, maxPlaces: EDIT_PLACES_MAX, maxChars: 40_000, plan });
  const signal = new AbortController().signal;
  const read = async (section: string, offset?: number) => {
    const r = await executor.run("read_note_section", { note_id: note.id, section_ids: [section], ...(offset === undefined ? {} : { offset }) }, { chars: 100_000, calls: 24 }, signal);
    if (r.kind !== "ok") throw new Error(JSON.stringify(r));
    return JSON.parse(r.content).sections[0] as { markdown: string; nextOffset: number | null };
  };
  const edit = async (section: string, action: string, markdown: string, find?: string, remaining = 100_000) => {
    const r = await tool.prepare({ edits: [{ note_id: note.id, section_id: section, action, markdown, ...(find === undefined ? {} : { find }) }] }, signal, remaining);
    if (r.kind === "ok") return r.ending.kind === "edits" ? r.ending.notes[0]!.edits.map(e => ("ids" in e.target ? e.target.ids : [])) : null;
    expect(r.content).not.toContain("Secret title");
    return JSON.parse(r.content) as { problems: Array<{ code: string }>; sections?: Array<{ markdown: string }> };
  };
  const written = async (action: string, markdown: string, find?: string) => {
    const r = await tool.prepare({ edits: [{ note_id: note.id, section_id: blocks[0]!.id, action, markdown, ...(find === undefined ? {} : { find }) }] }, signal, 100_000);
    if (r.kind !== "ok" || r.ending.kind !== "edits") throw new Error(JSON.stringify(r));
    return JSON.stringify(r.ending.notes[0]!.edits.map(e => e.blocks));
  };
  return { read, edit, written, owner, asker, group };
}

describe("replacing a section", () => {
  it("after reading it, and after the refusal that shows it", async () => {
    const q = await question("owner");
    const { markdown } = await q.read("h1aaaaaaaa");
    expect(await q.edit("h1aaaaaaaa", "replace_section", markdown.replace("Body", "Text"))).toEqual([["p1"]]);

    const refused = await q.edit("h2bbbbbbbb", "replace_section", "## Second\n\nOther.");
    expect(refused).toMatchObject({ problems: [{ code: "changed" }], sections: [{ markdown: "## Second\n\nSame words.\n\nSame words." }] });
    expect(await q.edit("h2bbbbbbbb", "replace_section", "## Second\n\nSame words.\n\nOther words.")).toEqual([["p3"]]);
  });

  it("one that takes two pages: only after both", async () => {
    const q = await question("editor");
    const first = await q.read(LONG);
    expect(await q.edit(LONG, "replace_section", "## Third\n\nShort.", undefined, 0)).toMatchObject({ problems: [{ code: "changed" }] });
    expect((await q.read(LONG, first.nextOffset!)).nextOffset).toBeNull();
    expect(await q.edit(LONG, "replace_section", "## Third\n\nShort.")).toEqual([["p4"]]);
  });
});

describe("other edits of a real note", () => {
  it("text that is there twice, and text that would stay the same", async () => {
    const q = await question("owner");
    expect(await q.edit("h2bbbbbbbb", "replace_text", "Other.", "Same words.")).toMatchObject({ problems: [{ code: "ambiguous" }] });
    expect(await q.edit("h1aaaaaaaa", "replace_text", "Body of the first section.", "Body of the first section.")).toMatchObject({ problems: [{ code: "no_change" }] });
  });

  it.each([["viewer", "forbidden"], ["none", "not_found"]] as const)("someone who is %s: %s, without the note's text or title", async (role, code) => {
    const q = await question(role);
    const r = await q.edit("h1aaaaaaaa", "replace_section", "x");
    expect(r).toMatchObject({ problems: [{ code }] });
    expect(r).not.toHaveProperty("sections");
  });
});

describe("links in the new text", () => {
  const UNREADABLE = "00000000-0000-4000-8000-000000000000";
  const linked: Blk[] = [
    { id: "h1aaaaaaaa", type: "heading", level: 2, text: "First" },
    { id: "p1", inline: ["See ", { wikilink: "Budget" }, " first."] },
    { id: "p2", text: "Next." },
  ];

  it("in a group's note: only the group's notes are named, others go, and the note's own link stays", async () => {
    const q = await question("member", linked);
    const [mine, theirs, team] = [
      await seedNote(ctx.db, { ownerId: q.asker.id }, { title: "Own diary" }),
      await seedNote(ctx.db, { ownerId: q.owner.id }, { title: "Closed file" }),
      await seedNote(ctx.db, { groupId: q.group!.id }, { title: "Team plan" }),
    ];
    const added = await q.written("add", `Based on /notes/${mine.id}, [the file](/notes/${theirs.id}) and /notes/${team.id}`);
    expect(added).toContain("Team plan");
    expect(added).toContain("the file");
    for (const gone of ["Own diary", "Closed file", mine.id, mine.slug, theirs.id, theirs.slug]) expect(added).not.toContain(gone);

    const { markdown } = await q.read("h1aaaaaaaa");
    const whole = await q.written("replace_section", markdown.replace("first.", `last, unlike [this](/notes/${theirs.id}).`));
    expect(whole).toContain(`/notes/${UNREADABLE}`);
    expect(whole).toContain("Budget");
    expect(whole).not.toContain(theirs.id);
  });

  it("text that was only such a link leaves nothing to change", async () => {
    const q = await question("owner", linked);
    const other = await seedNote(ctx.db, { ownerId: q.owner.id }, { title: "Closed file" });
    expect(await q.edit("h1aaaaaaaa", "replace_text", `/notes/${other.id}`, "Next.")).toMatchObject({ problems: [{ code: "no_change" }] });
  });
});
