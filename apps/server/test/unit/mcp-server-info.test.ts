/**
 * #108: the three declared strings of `McpServer`.
 *
 * The `MCP_SERVER_VERSION` check does **not** cover the dist or `/out` layout: it only proves that `apps/server/package.json` resolves under `src`.
 * The copy at the deploy root was verified once by hand and has no continuous guard (changing the deploy shape of `docker/Dockerfile`, or moving `mcp/`
 * one level deeper, would not be noticed here).
 */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { hasCollabReadTools, hasOpenNotesAsFiles, registerMcpTools } from "../../src/mcp/register.js";
import type { McpToolCtx } from "../../src/mcp/context.js";
import { canWriteNotes } from "../../src/mcp/write-scope.js";
import { mcpInstructions, MCP_SERVER_NAME, MCP_SERVER_VERSION } from "../../src/mcp/server-info.js";
import { listNotesInput } from "../../src/mcp/tools/list-notes.js";
import { searchNotesInputFor } from "../../src/mcp/tools/search-notes.js";

/** The test reads the repo path itself, independent of the implementation's path computation: that is what gives it something to compare against. */
const pkgVersion = (
  JSON.parse(
    readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../package.json"), "utf8")
  ) as { version: string }
).version;

/** #417: read-write and read-only each split again by whether `open_notes_as_files` is on the list: four forms in total; an assertion that holds for all forms runs four times. */
const ALL_FORMS = [
  ["read-write + files", true, true],
  ["read-write", true, false],
  ["read-only + files", false, true],
  ["read-only", false, false],
] as const;
const READ_ONLY_FORMS = [false, true].map(files => mcpInstructions(false, files, true));

const FILES_HINT_WRITE = "If you have a shell, use open_notes_as_files to change much of a note, or many notes.";
const FILES_HINT_READ_ONLY = "If you have a shell, use open_notes_as_files to read many or whole notes.";
const FOLDERS_AND_REFERENCES = "Notes can sit in folders (list_folders) and cite references (list_note_references).";
const READING = "Call read_note_outline, then read_note_section per section in 4000-character pages: pass `offset` until `truncated` is false.";
const SIX_SHAPES = [
  ["read-write + files", true, true, true],
  ["read-write", true, false, true],
  ["read-write, no collab", true, false, false],
  ["read-only + files", false, true, true],
  ["read-only", false, false, true],
  ["read-only, no collab", false, false, false],
] as const;

describe("#108 MCP server-info", () => {
  it("name is literally knotebook (the same as the config key name docs/mcp.md tells users to fill in)", () => {
    expect(MCP_SERVER_NAME).toBe("knotebook");
  });

  it("version equals the version in apps/server/package.json verbatim (not hard-coded, and not the retired 0.0.0)", () => {
    expect(MCP_SERVER_VERSION).toBe(pkgVersion);
    expect(MCP_SERVER_VERSION).toMatch(/^\d+\.\d+\.\d+/);
  });

  // #108: read-write and read-only are either/or, not additive; since #417 each further splits on the files sentence, so all four forms are measured separately and each is checked for forbidden words.
  // How much headroom is left is documented only in the comment inside `server-info.ts`: the number is deliberately not copied here again (#146: a copied
  // version said about 20 when the real value was 40, long stale). When hitting the limit, shorten the text first, don't raise this cap.
  it.each(ALL_FORMS)("instructions (%s) <= 1000 UTF-16 code units (every initialize puts them into the model's context)", (_label, canWrite, files) => {
    const text = mcpInstructions(canWrite, files, true);
    expect(text.length).toBeGreaterThan(0);
    expect(text.length).toBeLessThanOrEqual(1000);
  });

  it.each(ALL_FORMS)("instructions (%s) contain no forbidden words (must not imply that the fingerprint is a 'have you read it' check)", (_label, canWrite, files) => {
    // This regex must have the same source as the grep that scans `apps/server/src/mcp/`.
    expect(mcpInstructions(canWrite, files, true)).not.toMatch(
      /without reading|has not read|cannot .*overwrite|must .*read|requires .*read|only after reading/i
    );
  });

  // The either/or itself: the two share one BASE and differ in the tail. If one constant were returned on both sides, this case catches it.
  it.each([true, false])("the two instructions share the same opening and differ in the tail (files sentence %s)", files => {
    const rw = mcpInstructions(true, files, true);
    const ro = mcpInstructions(false, files, true);
    expect(rw).not.toBe(ro);
    expect(rw.startsWith("Knotebook notes over MCP.")).toBe(true);
    expect(ro.startsWith("Knotebook notes over MCP.")).toBe(true);
    expect(rw).toContain("edit_note");
    expect(ro).not.toContain("edit_note");
    expect(ro).not.toContain("create_note");
  });

  it.each(ALL_FORMS)("#175: instructions (%s) visibility sentence covers groups, and the field name is owner", (_label, canWrite, files) => {
    const text = mcpInstructions(canWrite, files, true);
    expect(text).toContain("Notes you can see include ones shared with you and your groups' notes:");
    expect(text).toContain("result carries `owner` and `role` so you can tell whose content you are reading.");
    expect(text).not.toContain("ones other people shared with you");
    // #175: the field was renamed to `owner`; keeping the old name in instructions would send the model to read a key that doesn't exist.
    expect(text).not.toContain("ownerHandle");
  });

  // #177: truncation now counts the length after JSON escaping (`truncateText` in `limits.ts`). The old sentence "cut at 200 characters." is false for
  // titles containing `"`, `\` or C0 (101 `"` get cut to 100), so both are pinned: the new sentence is present and the old one is absent.
  it.each(ALL_FORMS)("#177: instructions (%s) say 200 after escaping, not 200 of the raw length", (_label, canWrite, files) => {
    const text = mcpInstructions(canWrite, files, true);
    expect(text).toContain("Headings and titles are cut at 200 characters as written in JSON.");
    expect(text).not.toContain("cut at 200 characters.");
  });

  it("#247 read-only instructions: the remedy is to turn on 'Create and edit notes' via the pencil on the token row in Settings -> Authorization, and reconnect; <= 1000", () => {
    for (const ro of READ_ONLY_FORMS) {
      expect(ro).toContain('turn on "Create and edit notes" (notes:write) for this credential via the pencil on its row in Settings → Authorization');
      expect(ro).toContain("then reconnect so the writing tools appear");
      expect(ro).not.toContain("Settings → Account");
      expect(ro).not.toContain("create a token");
      expect(ro.length).toBeLessThanOrEqual(1000);
    }
  });
});

describe("#180: the read-write instructions say six ops", () => {
  // #381: rename needs `if_match` too: the sentence is now "all but append need", and the old "append and rename" is pinned absent.
  it.each([true, false])("contains 'six ops; all but append need `if_match`', not 'five ops' or 'all but append and rename'; the read-only form is unchanged (files sentence %s)", files => {
    const rw = mcpInstructions(true, files, true);
    expect(rw).toContain("six ops; all but append need `if_match`, the fingerprint of what you replace");
    expect(rw).not.toContain("all but append and rename");
    expect(rw).not.toContain("five ops");
    expect(mcpInstructions(false, files, true)).not.toContain("rename");
  });
});

// #181: the trash sentence goes into the BASE shared by both forms (list_trash exists for read-only credentials too); the two old phrasings dropped to make room in the budget are pinned absent.
// It doesn't vary by notes:delete: the two tools may not exist, so neither form may mention their names.
describe("#181: the trash sentence in instructions", () => {
  it.each(ALL_FORMS)("%s form contains the list_trash sentence, not the shortened old wording, and doesn't mention delete_note/restore_note", (_label, canWrite, files) => {
    const text = mcpInstructions(canWrite, files, true);
    expect(text).toContain("Only list_trash lists notes in the trash.");
    expect(text).not.toContain("there is no tool that returns a whole");
    expect(text).not.toContain("(id, heading, length)");
    expect(text).not.toContain("delete_note");
    expect(text).not.toContain("restore_note");
  });
});

describe("bulk transfer: the first sentence of instructions only talks about tools", () => {
  it.each(ALL_FORMS)("%s form starts with 'Tools read notes in sections: none returns a whole note.' and doesn't contain the old sentence 'Reading is always sectioned'", (_label, canWrite, files) => {
    const text = mcpInstructions(canWrite, files, true).replace(/\s+/g, " ");
    expect(text.startsWith("Knotebook notes over MCP. Tools read notes in sections: none returns a whole note. ")).toBe(true);
    expect(text).not.toContain("Reading is always sectioned");
  });
});

// Folders: the folder sentence goes into the BASE shared by both forms (list_folders is registered for any credential); the outline-limit sentence dropped to make room in the budget is pinned absent
// (the limit stays in the description of read_note_outline). Folder write tools may not exist (read-only, no notes:delete), so neither form may mention their names.
describe("folders: the folder sentence in instructions", () => {
  it.each(ALL_FORMS)("%s form contains the folder sentence, not the outline-limit sentence, and doesn't mention folder write tools", (_label, canWrite, files) => {
    const text = mcpInstructions(canWrite, files, true);
    expect(text).toContain(FOLDERS_AND_REFERENCES);
    expect(text).not.toContain("Notes can sit in folders; list_folders shows their paths.");
    expect(text).not.toContain("an outline at most 100 sections");
    expect(text).not.toContain("create_folder");
    expect(text).not.toContain("delete_folder");
    expect(text).not.toContain("move_note_to_folder");
  });
});

// list_note_references is registered outside the collab gate for every credential, so every shape names it.
describe("references: every shape names list_note_references", () => {
  it.each(SIX_SHAPES)("%s: names list_note_references in the folder sentence and stays within 1000", (_label, canWrite, files, canRead) => {
    const text = mcpInstructions(canWrite, files, canRead);
    expect(text).toContain(FOLDERS_AND_REFERENCES);
    expect(text.length).toBeLessThanOrEqual(1000);
  });

  // The reading sentence was shortened to make room; it must still give the order, the page size and how to page.
  it.each(ALL_FORMS)("%s form keeps the reading sentence: outline first, sections in 4000-character pages, `offset` until `truncated` is false", (_label, canWrite, files) => {
    const text = mcpInstructions(canWrite, files, true).replace(/\s+/g, " ");
    expect(text).toContain(READING);
    expect(text).not.toContain("4000 characters per call");
  });
});

// The reference write tools record what they change and the edits list can revert it, so the read-write sentence names references too.
// The old content-only sentence is pinned absent; the shapes without the revert route (no collab) and the read-only ones promise nothing.
describe("references: the read-write instructions say reference changes are recorded", () => {
  const RECORDED = "A successful write that changes a note's content or references is recorded, and can usually be undone.";
  it.each([true, false])("read-write form (files sentence %s) has the sentence with references, not the content-only one", files => {
    const text = mcpInstructions(true, files, true);
    expect(text).toContain(RECORDED);
    expect(text).not.toContain("A successful write that changes a note's content is recorded");
  });

  it.each([
    ["read-only + files", false, true, true],
    ["read-only", false, false, true],
    ["read-write, no collab", true, false, false],
    ["read-only, no collab", false, false, false],
  ] as const)("%s promises no record or undo", (_label, canWrite, files, canRead) => {
    const text = mcpInstructions(canWrite, files, canRead);
    expect(text).not.toContain("is recorded");
    expect(text).not.toContain("undone");
  });
});

// #417: the per-call limit sentences of list_notes/search_notes were swapped out to make room for the files sentence; both limits remain in the `.describe()` of each `limit`,
// and both sides are pinned: absent from instructions, present in `.describe()` (the numbers are copied literally, so a changed constant turns this red).
describe("#417: the limits of list_notes/search_notes appear only in each limit's description", () => {
  it.each(ALL_FORMS)("%s form doesn't contain the limit sentence; the .describe() of limit says 1 to 100 / 1 to 50", (_label, canWrite, files) => {
    const text = mcpInstructions(canWrite, files, true).replace(/\s+/g, " ");
    expect(text).not.toContain("list_notes returns at most 100 notes per call");
    expect(text).not.toContain("search_notes at most 50");
    expect(listNotesInput.limit.description).toContain("1 to 100.");
    for (const hasExtractor of [true, false]) expect(searchNotesInputFor(hasExtractor).limit.description).toContain("1 to 50.");
  });
});

// #417: the `open_notes_as_files` sentence is appended only when it is on the list (token + collab + editing), one for read-write and one for read-only, not mixed;
// the two forms where it is not on the list don't mention it at all (the list and instructions use one criterion; the wire comparison is in `test/mcp-open-notes-as-files.test.ts`).
describe("#417: the files sentence in instructions", () => {
  it("read-write + files: appended after the read-write tail; doesn't contain the read-only sentence", () => {
    const text = mcpInstructions(true, true, true);
    expect(text.endsWith(` ${FILES_HINT_WRITE}`)).toBe(true);
    expect(text).not.toContain(FILES_HINT_READ_ONLY);
  });

  it("read-only + files: only talks about reading, appended before the read-only tail; doesn't contain the editing sentence", () => {
    const text = mcpInstructions(false, true, true);
    expect(text).toContain(`${FILES_HINT_READ_ONLY} This credential is read-only`);
    expect(text).not.toContain(FILES_HINT_WRITE);
    expect(text).not.toContain("change much of");
  });

  it.each([true, false])("without this tool (canWrite %s): open_notes_as_files isn't mentioned", canWrite => {
    expect(mcpInstructions(canWrite, false, true)).not.toContain("open_notes_as_files");
  });

  it.each(ALL_FORMS)("%s form doesn't mention the old tool name", (_label, canWrite, files) => {
    expect(mcpInstructions(canWrite, files, true)).not.toContain("bulk_transfer");
  });
});

describe("comments: one line in each form", () => {
  it.each(ALL_FORMS)("%s form names read_comments and list_notifications and says to poll", (_label, canWrite, files) => {
    const text = mcpInstructions(canWrite, files, true);
    expect(text).toContain("read_comments");
    expect(text).toContain("poll list_notifications");
  });

  it.each([true, false])("only the read-write form names post_comment (files sentence %s)", files => {
    expect(mcpInstructions(true, files, true)).toContain("Comments: read_comments, post_comment; poll list_notifications for mentions.");
    expect(mcpInstructions(false, files, true)).toContain("Comments: read_comments; poll list_notifications for mentions.");
    expect(mcpInstructions(false, files, true)).not.toContain("post_comment");
  });
});

// A token's tool results carry the unread notice, so its forms point at that field instead of asking it to poll.
describe("comments: the unread-notice line of an agent's credential", () => {
  it.each(SIX_SHAPES)("%s: names list_notifications, doesn't say poll, stays within 1000 and free of the forbidden words", (_label, canWrite, files, canRead) => {
    const text = mcpInstructions(canWrite, files, canRead, true);
    expect(text).toContain("list_notifications");
    expect(text).toContain("list_notifications when a result has unreadNotifications.");
    expect(text).not.toMatch(/poll/i);
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(text).not.toMatch(/without reading|has not read|cannot .*overwrite|must .*read|requires .*read|only after reading/i);
  });

  it.each([true, false])("the full forms keep the comment tools in the same line (files sentence %s)", files => {
    expect(mcpInstructions(true, files, true, true)).toContain("Comments: read_comments, post_comment; list_notifications when a result has unreadNotifications.");
    expect(mcpInstructions(false, files, true, true)).toContain("Comments: read_comments; list_notifications when a result has unreadNotifications.");
  });

  it.each([true, false])("a session's no-collab form still says to poll (canWrite %s)", canWrite => {
    expect(mcpInstructions(canWrite, false, false)).toContain("Poll list_notifications for mentions.");
  });
});

// Without collab the read/edit/comment tools don't exist, so these two forms are checked against the same text rules as the others.
const NO_READ_FORMS = [
  ["read-write, no collab", true],
  ["read-only, no collab", false],
] as const;

describe("instructions without collab", () => {
  it.each(NO_READ_FORMS)("%s: within the length cap and free of the forbidden words", (_label, canWrite) => {
    const text = mcpInstructions(canWrite, false, false);
    expect(text.length).toBeLessThanOrEqual(1000);
    expect(text).not.toMatch(/without reading|has not read|cannot .*overwrite|must .*read|requires .*read|only after reading/i);
  });

  it.each(NO_READ_FORMS)("%s: keeps the visibility, escaping, trash and folder sentences", (_label, canWrite) => {
    const text = mcpInstructions(canWrite, false, false);
    expect(text).toContain("Notes you can see include ones shared with you and your groups' notes:");
    expect(text).toContain("result carries `owner` and `role` so you can tell whose content you are reading.");
    expect(text).toContain("Headings and titles are cut at 200 characters as written in JSON.");
    expect(text).toContain("Only list_trash lists notes in the trash.");
    expect(text).toContain(FOLDERS_AND_REFERENCES);
    expect(text).not.toContain("Notes can sit in folders; list_folders shows their paths.");
    expect(text).not.toContain("ownerHandle");
  });
});

describe("instructions name only tools that are registered for the same credential and deployment", () => {
  const LIVE = { collab: {} as never, editing: {} as never };
  const SCOPES = [
    ["read-only token", { authKind: "token", tokenScope: "notes:read" }],
    ["read-write token", { authKind: "token", tokenScope: "notes:read notes:write" }],
    ["read-write-move-delete token", { authKind: "token", tokenScope: "notes:read notes:write notes:move notes:delete" }],
    ["session", { authKind: "session", tokenScope: null }],
  ] as const;
  const SHAPES = SCOPES.flatMap(([label, auth]) => [
    [`${label}, collab`, { ...auth, ...LIVE }],
    [`${label}, no collab`, { ...auth }],
  ] as const);

  function registered(ctx: Partial<McpToolCtx>): string[] {
    const names: string[] = [];
    const fake = { registerTool: (name: string) => void names.push(name) };
    registerMcpTools(fake as unknown as McpServer, ctx as McpToolCtx);
    return names;
  }

  // Every tool any shape registers: a name from here that shows up in the text must be registered for that shape.
  const KNOWN = [...new Set(SHAPES.flatMap(([, ctx]) => registered(ctx as Partial<McpToolCtx>)))];

  it.each(SHAPES)("%s", (_label, shape) => {
    const ctx = shape as Partial<McpToolCtx>;
    const text = mcpInstructions(canWriteNotes(ctx as McpToolCtx), hasOpenNotesAsFiles(ctx as McpToolCtx), hasCollabReadTools(ctx as McpToolCtx), ctx.authKind === "token");
    const have = new Set(registered(ctx));
    const named = KNOWN.filter(name => new RegExp(`\\b${name}\\b`).test(text));
    expect(named.filter(name => !have.has(name))).toEqual([]);
    // The reading tools are the entry point of the full form: it must send the model to them exactly when they exist.
    expect(text.includes("read_note_outline")).toBe(have.has("read_note_outline"));
    expect(text.length).toBeLessThanOrEqual(1000);
  });
});
