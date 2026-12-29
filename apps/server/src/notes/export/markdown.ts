import { uploadServedName } from "@knotebook/shared";
import { casefoldKey, sanitizeSegment } from "../../transfer/paths.js";

const UPLOAD_URL_RE = /(?<=[("'\s=]|^)\/api\/uploads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?=[)"'\s>]|$)/gi;

export interface ExportUploadRow {
  id: string;
  mime: string;
  fileName: string | null;
}

export interface PlannedAsset {
  uploadId: string;
  /** Safe filename under `assets/` inside the ZIP archive. */
  assetName: string;
}

export function formatExportMarkdown(title: string, body: string): string {
  const cleanTitle = title.replace(/\r?\n/g, " ").trim() || "Untitled";
  const trimmedBody = body.replace(/\r\n/g, "\n").trimEnd();
  if (trimmedBody === "") return `# ${cleanTitle}\n`;
  return `# ${cleanTitle}\n\n${trimmedBody}\n`;
}

const FENCE_OPEN_RE = /^ {0,3}(`{3,}|~{3,})/;

/** Inline code spans in a run of non-fenced text; a span never crosses a blank line. */
function inlineCodeRanges(text: string, base: number, ranges: Array<[number, number]>): void {
  const tickRun = /`+/g;
  let m: RegExpExecArray | null;
  while ((m = tickRun.exec(text)) !== null) {
    const open = m[0];
    const start = m.index;
    const after = start + open.length;
    const paragraphEnd = text.slice(after).search(/\n[ \t]*\n/);
    const limit = paragraphEnd === -1 ? text.length : after + paragraphEnd;
    const closeRe = /`+/g;
    closeRe.lastIndex = after;
    let close: RegExpExecArray | null;
    let end = -1;
    while ((close = closeRe.exec(text)) !== null && close.index < limit) {
      if (close[0].length === open.length) {
        end = close.index + close[0].length;
        break;
      }
    }
    if (end === -1) continue;
    ranges.push([base + start, base + end]);
    tickRun.lastIndex = end;
  }
}

/** Character ranges of fenced code blocks and inline code spans, where upload URLs are literal text. */
function codeRanges(markdown: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let pos = 0;
  let textStart = 0;
  let fence: { char: string; len: number; start: number } | null = null;
  while (pos < markdown.length) {
    const nl = markdown.indexOf("\n", pos);
    const lineEnd = nl === -1 ? markdown.length : nl + 1;
    const line = markdown.slice(pos, nl === -1 ? markdown.length : nl);
    if (fence) {
      const closeRe = new RegExp(`^ {0,3}${fence.char === "`" ? "`" : "~"}{${fence.len},}[ \\t]*$`);
      if (closeRe.test(line)) {
        ranges.push([fence.start, lineEnd]);
        fence = null;
        textStart = lineEnd;
      }
    } else {
      const open = FENCE_OPEN_RE.exec(line);
      if (open && !(open[1]![0] === "`" && line.slice(open[0].length).includes("`"))) {
        inlineCodeRanges(markdown.slice(textStart, pos), textStart, ranges);
        fence = { char: open[1]![0]!, len: open[1]!.length, start: pos };
      }
    }
    pos = lineEnd;
  }
  // An unclosed fence runs to the end of the document.
  if (fence) ranges.push([fence.start, markdown.length]);
  else inlineCodeRanges(markdown.slice(textStart), textStart, ranges);
  return ranges;
}

function inRanges(ranges: ReadonlyArray<[number, number]>, index: number): boolean {
  return ranges.some(([start, end]) => index >= start && index < end);
}

/** Lowercased, deduplicated upload UUIDs referenced as `/api/uploads/<uuid>` in document order, outside code. */
export function extractNoteUploadIds(markdown: string): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  const code = codeRanges(markdown);
  for (const match of markdown.matchAll(UPLOAD_URL_RE)) {
    if (inRanges(code, match.index)) continue;
    const id = match[1]!.toLowerCase();
    if (seen.has(id)) continue;
    seen.add(id);
    ordered.push(id);
  }
  return ordered;
}

function splitAssetName(served: string): { stem: string; ext: string } {
  const dot = served.lastIndexOf(".");
  if (dot <= 0 || dot === served.length - 1) return { stem: served, ext: "" };
  const ext = served.slice(dot);
  if (!/^\.[A-Za-z0-9]{1,15}$/.test(ext)) return { stem: served, ext: "" };
  return { stem: served.slice(0, dot), ext };
}

function claimAssetName(taken: Set<string>, served: string): string {
  const { stem, ext } = splitAssetName(served);
  const safeStem = sanitizeSegment(stem);
  let candidate = `${safeStem}${ext}`;
  let n = 2;
  while (taken.has(casefoldKey(candidate))) {
    candidate = `${safeStem} (${n})${ext}`;
    n += 1;
  }
  taken.add(casefoldKey(candidate));
  return candidate;
}

/** Encodes a single path segment for both Markdown `(... )` links and HTML `src="..."` attributes. */
export function encodeAssetSegment(name: string): string {
  return encodeURIComponent(name).replace(/[()']/g, ch => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`);
}

/**
 * Rewrites `/api/uploads/<id>` links outside code belonging to `available` (this note's existing uploads) to `./assets/<name>`
 * and returns the ordered list of assets to pack into the archive.
 */
export function rewriteMarkdownUploads(
  markdown: string,
  available: readonly ExportUploadRow[],
): { markdown: string; assets: PlannedAsset[] } {
  const byId = new Map<string, ExportUploadRow>(available.map(row => [row.id.toLowerCase(), row]));
  const taken = new Set<string>();
  const plannedById = new Map<string, PlannedAsset>();
  const assets: PlannedAsset[] = [];

  for (const id of extractNoteUploadIds(markdown)) {
    const row = byId.get(id);
    if (!row) continue;
    const assetName = claimAssetName(taken, uploadServedName(row.fileName, row.mime, row.id));
    const planned: PlannedAsset = { uploadId: row.id, assetName };
    plannedById.set(id, planned);
    assets.push(planned);
  }

  if (assets.length === 0) return { markdown, assets: [] };

  const code = codeRanges(markdown);
  const rewritten = markdown.replace(UPLOAD_URL_RE, (full, rawId: string, offset: number) => {
    if (inRanges(code, offset)) return full;
    const planned = plannedById.get(rawId.toLowerCase());
    if (!planned) return full;
    return `./assets/${encodeAssetSegment(planned.assetName)}`;
  });

  return { markdown: rewritten, assets };
}
