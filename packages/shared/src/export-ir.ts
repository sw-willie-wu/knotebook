import { clampFrameHeight, frameHtmlTooLarge, type FrameScriptsPolicy } from "./frame-block.js";
import { safeMediaUrl } from "./media-url.js";
import { normalizeAnchor, wikilinkVisibleText } from "./site-link.js";

export const EXPORT_IR_VERSION = 1 as const;

export type ExportTextAlign = "left" | "center" | "right" | "justify";

export interface ExportInlineStyle {
  bold?: boolean;
  italic?: boolean;
  underline?: boolean;
  strike?: boolean;
  code?: boolean;
  textColor?: string;
  backgroundColor?: string;
}

export type ExportInline =
  | { type: "text"; text: string; styles?: ExportInlineStyle }
  | { type: "link"; href: string; content: ExportInline[] }
  | { type: "wikilink"; targetNoteId: string; text: string; anchorBlockId?: string }
  | { type: "inlineImage"; url: string; assetId?: string; alt?: string; width?: number }
  | { type: "hardBreak" };

export interface ExportTableCell {
  content: ExportInline[];
  colspan?: number;
  rowspan?: number;
  textColor?: string;
  backgroundColor?: string;
  textAlignment?: ExportTextAlign;
}

export interface ExportBlockBase {
  id: string;
  textColor?: string;
  backgroundColor?: string;
  textAlignment?: ExportTextAlign;
  children?: ExportBlock[];
}

export type ExportBlock =
  | (ExportBlockBase & { type: "paragraph"; content: ExportInline[] })
  | (ExportBlockBase & { type: "heading"; level: 1 | 2 | 3 | 4 | 5 | 6; isToggleable?: boolean; content: ExportInline[] })
  | (ExportBlockBase & { type: "bulletListItem"; content: ExportInline[] })
  | (ExportBlockBase & { type: "numberedListItem"; start?: number; content: ExportInline[] })
  | (ExportBlockBase & { type: "checkListItem"; checked: boolean; content: ExportInline[] })
  | (ExportBlockBase & { type: "toggleListItem"; content: ExportInline[] })
  | (ExportBlockBase & { type: "quote"; content: ExportInline[] })
  | (ExportBlockBase & { type: "divider" })
  | (ExportBlockBase & { type: "codeBlock"; language: string; code: string })
  | (ExportBlockBase & { type: "math"; tex: string })
  | (ExportBlockBase & { type: "mermaid"; code: string })
  | (ExportBlockBase & { type: "frame"; html: string; height: number; tooLarge?: boolean })
  | (ExportBlockBase & { type: "table"; headerRows?: number; headerCols?: number; columnWidths?: Array<number | null>; rows: ExportTableCell[][] })
  | (ExportBlockBase & { type: "columnList"; columns: Array<{ width: number; blocks: ExportBlock[] }> })
  | (ExportBlockBase & { type: "image"; url: string; assetId?: string; name?: string; caption?: string; previewWidth?: number })
  | (ExportBlockBase & { type: "audio" | "video" | "file"; url: string; assetId?: string; name?: string; caption?: string; previewWidth?: number });

export interface ExportAssetMeta {
  id: string;
  mime: string;
  fileName: string;
  size: number;
}

export interface ExportDocumentIr {
  schema_version: typeof EXPORT_IR_VERSION;
  title: string;
  exportedAt: string;
  frameScripts: FrameScriptsPolicy;
  blocks: ExportBlock[];
  assets: ExportAssetMeta[];
}

const NOTE_UPLOAD_URL_RE = /^\/api\/uploads\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[?#]|$)/i;
const SAFE_LINK_HREF_RE = /^(?:https?:\/\/|mailto:|\/(?!\/)|#)/i;
const VALID_ALIGN = new Set<ExportTextAlign>(["left", "center", "right", "justify"]);

/** Returns the lowercase upload UUID if `url` is a relative `/api/uploads/<uuid>` reference, else `null`. */
export function extractNoteUploadIdFromUrl(url: string): string | null {
  const m = NOTE_UPLOAD_URL_RE.exec(url.trim());
  return m ? m[1]!.toLowerCase() : null;
}

function safeLinkHref(raw: unknown): string {
  if (typeof raw !== "string") return "";
  const trimmed = raw.trim();
  return SAFE_LINK_HREF_RE.test(trimmed) ? trimmed : "";
}

function cleanColor(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const trimmed = value.trim();
  if (trimmed === "" || trimmed === "default") return undefined;
  return trimmed;
}

function cleanAlign(value: unknown): ExportTextAlign | undefined {
  if (typeof value !== "string") return undefined;
  return VALID_ALIGN.has(value as ExportTextAlign) ? (value as ExportTextAlign) : undefined;
}

function convertInlineStyle(raw: unknown): ExportInlineStyle | undefined {
  if (!raw || typeof raw !== "object") return undefined;
  const s = raw as Record<string, unknown>;
  const out: ExportInlineStyle = {};
  if (s.bold === true) out.bold = true;
  if (s.italic === true) out.italic = true;
  if (s.underline === true) out.underline = true;
  if (s.strike === true) out.strike = true;
  if (s.code === true) out.code = true;
  const tc = cleanColor(s.textColor);
  if (tc) out.textColor = tc;
  const bc = cleanColor(s.backgroundColor);
  if (bc) out.backgroundColor = bc;
  return Object.keys(out).length > 0 ? out : undefined;
}

export interface ExportIrConvertOptions {
  /** Base origin for `safeMediaUrl` resolution (e.g. `https://knotebook.invalid` or `window.location.origin`). */
  baseUrl: string;
  /** Visible target titles keyed by lowercase note id; absent targets fall back to `snapshotTitle`. */
  titles?: ReadonlyMap<string, string>;
}

function convertInlines(raw: unknown, opts: ExportIrConvertOptions): ExportInline[] {
  if (typeof raw === "string") {
    return raw === "" ? [] : [{ type: "text", text: raw }];
  }
  if (!Array.isArray(raw)) return [];
  const out: ExportInline[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const node = item as Record<string, unknown>;
    if (node.type === "text" && typeof node.text === "string") {
      if (node.text === "") continue;
      const styles = convertInlineStyle(node.styles);
      out.push(styles ? { type: "text", text: node.text, styles } : { type: "text", text: node.text });
    } else if (node.type === "link") {
      const content = convertInlines(node.content, opts);
      const href = safeLinkHref(node.href);
      if (href) {
        out.push({ type: "link", href, content });
      } else {
        out.push(...content);
      }
    } else if (node.type === "wikilink") {
      const p = (node.props ?? {}) as Record<string, unknown>;
      const targetNoteId = typeof p.targetNoteId === "string" ? p.targetNoteId : "";
      const snapshotTitle = typeof p.snapshotTitle === "string" ? p.snapshotTitle : "";
      const label = typeof p.label === "string" ? p.label : "";
      const anchorBlockId = normalizeAnchor(p.anchorBlockId);
      const liveTitle = targetNoteId ? opts.titles?.get(targetNoteId.toLowerCase()) : undefined;
      const text = label.trim() !== ""
        ? label
        : liveTitle !== undefined && liveTitle !== ""
          ? liveTitle
          : wikilinkVisibleText({ targetNoteId, snapshotTitle, label, anchorBlockId });
      out.push({
        type: "wikilink",
        targetNoteId,
        text,
        ...(anchorBlockId ? { anchorBlockId } : {}),
      });
    } else if (node.type === "inlineImage") {
      const p = (node.props ?? {}) as Record<string, unknown>;
      const rawUrl = typeof p.url === "string" ? p.url : "";
      // Pending uploads have no final URL yet; drop them cleanly.
      if (!rawUrl) continue;
      const url = safeMediaUrl(rawUrl, opts.baseUrl);
      if (!url) continue;
      const alt = typeof p.name === "string" && p.name !== "" ? p.name : undefined;
      const width = typeof p.width === "number" && Number.isFinite(p.width) && p.width > 0 ? Math.round(p.width) : undefined;
      out.push({
        type: "inlineImage",
        url,
        ...(alt ? { alt } : {}),
        ...(width ? { width } : {}),
      });
    } else if (node.type === "hardBreak") {
      out.push({ type: "hardBreak" });
    }
  }
  return out;
}

function joinPlainText(raw: unknown): string {
  if (typeof raw === "string") return raw;
  if (!Array.isArray(raw)) return "";
  let text = "";
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const node = item as Record<string, unknown>;
    if (node.type === "text" && typeof node.text === "string") text += node.text;
    else if (node.type === "hardBreak") text += "\n";
  }
  return text;
}

function convertTableCell(raw: unknown, opts: ExportIrConvertOptions): ExportTableCell {
  if (Array.isArray(raw)) {
    return { content: convertInlines(raw, opts) };
  }
  if (raw && typeof raw === "object") {
    const obj = raw as Record<string, unknown>;
    const props = (obj.props ?? {}) as Record<string, unknown>;
    const cell: ExportTableCell = { content: convertInlines(obj.content, opts) };
    if (typeof props.colspan === "number" && props.colspan > 1) cell.colspan = Math.floor(props.colspan);
    if (typeof props.rowspan === "number" && props.rowspan > 1) cell.rowspan = Math.floor(props.rowspan);
    const tc = cleanColor(props.textColor);
    if (tc) cell.textColor = tc;
    const bc = cleanColor(props.backgroundColor);
    if (bc) cell.backgroundColor = bc;
    const align = cleanAlign(props.textAlignment);
    if (align) cell.textAlignment = align;
    return cell;
  }
  return { content: [] };
}

function convertBlock(raw: unknown, opts: ExportIrConvertOptions): ExportBlock | null {
  if (!raw || typeof raw !== "object") return null;
  const b = raw as Record<string, unknown>;
  const id = typeof b.id === "string" ? b.id : "";
  const type = typeof b.type === "string" ? b.type : "paragraph";
  const props = (b.props ?? {}) as Record<string, unknown>;

  const base: ExportBlockBase = { id };
  const tc = cleanColor(props.textColor);
  if (tc) base.textColor = tc;
  const bc = cleanColor(props.backgroundColor);
  if (bc) base.backgroundColor = bc;
  const align = cleanAlign(props.textAlignment);
  if (align) base.textAlignment = align;

  const rawChildren = Array.isArray(b.children) ? b.children : [];

  if (type === "columnList") {
    const columns: Array<{ width: number; blocks: ExportBlock[] }> = [];
    for (const child of rawChildren) {
      if (!child || typeof child !== "object") continue;
      const col = child as Record<string, unknown>;
      const colProps = (col.props ?? {}) as Record<string, unknown>;
      const width = typeof colProps.width === "number" && Number.isFinite(colProps.width) && colProps.width > 0 ? colProps.width : 1;
      const colBlocks = blocksToExportIr(Array.isArray(col.children) ? col.children : [], opts);
      columns.push({ width, blocks: colBlocks });
    }
    return { ...base, type: "columnList", columns };
  }

  const children = blocksToExportIr(rawChildren, opts);
  if (children.length > 0) base.children = children;

  switch (type) {
    case "heading": {
      const rawLevel = typeof props.level === "number" ? Math.round(props.level) : 1;
      const level = Math.min(6, Math.max(1, rawLevel)) as 1 | 2 | 3 | 4 | 5 | 6;
      return {
        ...base,
        type: "heading",
        level,
        ...(props.isToggleable === true ? { isToggleable: true } : {}),
        content: convertInlines(b.content, opts),
      };
    }
    case "bulletListItem":
      return { ...base, type: "bulletListItem", content: convertInlines(b.content, opts) };
    case "numberedListItem": {
      const start = typeof props.start === "number" && Number.isFinite(props.start) && props.start >= 1 ? Math.floor(props.start) : undefined;
      return { ...base, type: "numberedListItem", ...(start !== undefined && start !== 1 ? { start } : {}), content: convertInlines(b.content, opts) };
    }
    case "checkListItem":
      return { ...base, type: "checkListItem", checked: props.checked === true, content: convertInlines(b.content, opts) };
    case "toggleListItem":
      return { ...base, type: "toggleListItem", content: convertInlines(b.content, opts) };
    case "quote":
      return { ...base, type: "quote", content: convertInlines(b.content, opts) };
    case "divider":
      return { ...base, type: "divider" };
    case "codeBlock": {
      const language = typeof props.language === "string" && props.language.trim() !== "" ? props.language.trim() : "text";
      return { ...base, type: "codeBlock", language, code: joinPlainText(b.content) };
    }
    case "math":
      return { ...base, type: "math", tex: typeof props.tex === "string" ? props.tex : "" };
    case "mermaid":
      return { ...base, type: "mermaid", code: typeof props.code === "string" ? props.code : "" };
    case "frame": {
      const rawHtml = typeof props.html === "string" ? props.html : "";
      const tooLarge = frameHtmlTooLarge(rawHtml);
      return {
        ...base,
        type: "frame",
        html: tooLarge ? "" : rawHtml,
        height: clampFrameHeight(props.height),
        ...(tooLarge ? { tooLarge: true } : {}),
      };
    }
    case "table": {
      const tcContent = (b.content ?? {}) as Record<string, unknown>;
      const rawRows = Array.isArray(tcContent.rows) ? tcContent.rows : [];
      const rows: ExportTableCell[][] = rawRows.map((row: unknown) => {
        const cells = row && typeof row === "object" && Array.isArray((row as Record<string, unknown>).cells)
          ? ((row as Record<string, unknown>).cells as unknown[])
          : [];
        return cells.map(c => convertTableCell(c, opts));
      });
      const headerRows = typeof tcContent.headerRows === "number" && tcContent.headerRows > 0 ? Math.floor(tcContent.headerRows) : undefined;
      const headerCols = typeof tcContent.headerCols === "number" && tcContent.headerCols > 0 ? Math.floor(tcContent.headerCols) : undefined;
      const columnWidths = Array.isArray(tcContent.columnWidths)
        ? (tcContent.columnWidths as unknown[]).map(w => (typeof w === "number" && Number.isFinite(w) && w > 0 ? Math.round(w) : null))
        : undefined;
      return {
        ...base,
        type: "table",
        ...(headerRows !== undefined ? { headerRows } : {}),
        ...(headerCols !== undefined ? { headerCols } : {}),
        ...(columnWidths ? { columnWidths } : {}),
        rows,
      };
    }
    case "image":
    case "audio":
    case "video":
    case "file": {
      const rawUrl = typeof props.url === "string" ? props.url : "";
      const url = safeMediaUrl(rawUrl, opts.baseUrl);
      const name = typeof props.name === "string" && props.name !== "" ? props.name : undefined;
      const caption = typeof props.caption === "string" && props.caption !== "" ? props.caption : undefined;
      const previewWidth = typeof props.previewWidth === "number" && Number.isFinite(props.previewWidth) && props.previewWidth > 0 ? Math.round(props.previewWidth) : undefined;
      return {
        ...base,
        type,
        url,
        ...(name ? { name } : {}),
        ...(caption ? { caption } : {}),
        ...(previewWidth !== undefined ? { previewWidth } : {}),
      };
    }
    case "paragraph":
    default:
      return { ...base, type: "paragraph", content: convertInlines(b.content, opts) };
  }
}

/** Converts BlockNote `Block[]` into pure-data Export IR v1 blocks (knowledge metadata stripped, wikilinks resolved, URLs guarded). */
export function blocksToExportIr(blocks: readonly unknown[], opts: ExportIrConvertOptions): ExportBlock[] {
  const out: ExportBlock[] = [];
  for (const raw of blocks) {
    const converted = convertBlock(raw, opts);
    if (converted) out.push(converted);
  }
  return out;
}

function walkInlines(inlines: readonly ExportInline[], visit: (node: ExportInline) => void): void {
  for (const item of inlines) {
    visit(item);
    if (item.type === "link") walkInlines(item.content, visit);
  }
}

function walkBlocks(blocks: readonly ExportBlock[], visitBlock: (block: ExportBlock) => void, visitInline: (node: ExportInline) => void): void {
  for (const block of blocks) {
    visitBlock(block);
    if ("content" in block && Array.isArray(block.content)) {
      walkInlines(block.content, visitInline);
    }
    if (block.type === "table") {
      for (const row of block.rows) {
        for (const cell of row) walkInlines(cell.content, visitInline);
      }
    }
    if (block.type === "columnList") {
      for (const col of block.columns) walkBlocks(col.blocks, visitBlock, visitInline);
    }
    if (block.children) walkBlocks(block.children, visitBlock, visitInline);
  }
}

/** Returns unique lowercase upload UUIDs referenced by relative `/api/uploads/<uuid>` URLs in the IR blocks. */
export function collectExportIrUploadIds(blocks: readonly ExportBlock[]): string[] {
  const seen = new Set<string>();
  const addUrl = (url: string) => {
    const id = extractNoteUploadIdFromUrl(url);
    if (id) seen.add(id);
  };
  walkBlocks(
    blocks,
    block => {
      if (block.type === "image" || block.type === "audio" || block.type === "video" || block.type === "file") {
        addUrl(block.url);
      }
    },
    inline => {
      if (inline.type === "inlineImage") addUrl(inline.url);
    },
  );
  return [...seen];
}

/** Returns unique lowercase upload UUIDs referenced specifically by drawn image blocks or inline images. */
export function collectExportIrImageUploadIds(blocks: readonly ExportBlock[]): string[] {
  const seen = new Set<string>();
  const addUrl = (url: string) => {
    const id = extractNoteUploadIdFromUrl(url);
    if (id) seen.add(id);
  };
  walkBlocks(
    blocks,
    block => {
      if (block.type === "image") addUrl(block.url);
    },
    inline => {
      if (inline.type === "inlineImage") addUrl(inline.url);
    },
  );
  return [...seen];
}

/** Sets `assetId` on media blocks and inline images whose `/api/uploads/<uuid>` ID is present in `ownedIds` (lowercase). Mutates `blocks` in place. */
export function bindExportIrAssets(blocks: ExportBlock[], ownedIds: ReadonlySet<string>): void {
  walkBlocks(
    blocks,
    block => {
      if (block.type === "image" || block.type === "audio" || block.type === "video" || block.type === "file") {
        const id = extractNoteUploadIdFromUrl(block.url);
        if (id && ownedIds.has(id)) block.assetId = id;
      }
    },
    inline => {
      if (inline.type === "inlineImage") {
        const id = extractNoteUploadIdFromUrl(inline.url);
        if (id && ownedIds.has(id)) inline.assetId = id;
      }
    },
  );
}
