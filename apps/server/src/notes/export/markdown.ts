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

/** Lowercased, deduplicated upload UUIDs referenced as `/api/uploads/<uuid>` in document order. */
export function extractNoteUploadIds(markdown: string): string[] {
  const seen = new Set<string>();
  const ordered: string[] = [];
  for (const match of markdown.matchAll(UPLOAD_URL_RE)) {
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
 * Rewrites `/api/uploads/<id>` links belonging to `available` (this note's existing uploads) to `./assets/<name>`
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

  const rewritten = markdown.replace(UPLOAD_URL_RE, (full, rawId: string) => {
    const planned = plannedById.get(rawId.toLowerCase());
    if (!planned) return full;
    return `./assets/${encodeAssetSegment(planned.assetName)}`;
  });

  return { markdown: rewritten, assets };
}
