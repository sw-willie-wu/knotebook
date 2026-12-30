/**
 * #664: attachment text is searched only on a site with the extractor configured. The builders keep the note-only source
 * condition unless `includeAttachments` is set (guarded in mcp-query-builders.test.ts); this file guards where that flag
 * comes from and that the description says what each kind of site does.
 */
import { describe, expect, it } from "vitest";
import { readFileSync, readdirSync, statSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { searchNotesDescription, searchNotesOutputFor } from "../../src/mcp/tools/search-notes.js";

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../src");
const walk = (d: string): string[] => readdirSync(d).flatMap(f => { const p = path.join(d, f); return statSync(p).isDirectory() ? walk(p) : p.endsWith(".ts") ? [p] : []; });
const code = (p: string) => readFileSync(p, "utf8").replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/.*$/gm, "$1");

describe("#664 attachment search follows the extractor setting", () => {
  it("config.extractor is read only where the extraction service, the REST search routes and the MCP context are wired", () => {
    const counts: Record<string, number> = {};
    for (const p of walk(SRC)) {
      const n = (code(p).match(/\bconfig\.extractor\b/g) ?? []).length;
      if (n > 0) counts[path.relative(SRC, p).replace(/\\/g, "/")] = n;
    }
    expect(counts).toEqual({ "app.ts": 3, "index.ts": 1, "mcp/session-ctx.ts": 1 });
  });

  it("the description says attachments are not searched exactly when the extractor is not configured", () => {
    for (const canRead of [true, false]) {
      expect(searchNotesDescription(canRead, false)).toContain("Attachments are not searched.");
      expect(searchNotesDescription(canRead, true)).not.toContain("Attachments are not searched.");
      expect(searchNotesDescription(canRead, true)).toContain("read_note_attachment");
      expect(searchNotesDescription(canRead, false)).not.toContain("attachment`");
    }
  });

  it("only the configured search_notes mentions space_item_id and referenced files' text", () => {
    const reference = (hasExtractor: boolean, canRead: boolean) =>
      searchNotesOutputFor(canRead, hasExtractor).notes.element.shape.matches.element.shape.reference;
    for (const canRead of [true, false]) {
      expect(searchNotesDescription(canRead, false)).not.toContain("referenced files' text");
      expect(searchNotesDescription(canRead, true)).toContain("referenced files' text");
      expect(reference(false, canRead).description).not.toContain("space_item_id");
      expect(reference(true, canRead).description).toContain("space_item_id");
    }
  });
});
