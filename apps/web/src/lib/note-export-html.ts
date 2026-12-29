import {
  frameRunAllowed,
  type ExportBlock,
  type ExportDocumentIr,
  type ExportInline,
  type ExportTableCell,
} from "@knotebook/shared";
import { renderMathMathML } from "@/lib/katex";
import { renderMermaid } from "@/lib/mermaid";
import {
  EXPORT_FRAME_TOGGLE_SCRIPT,
  renderExportFrameBlock,
} from "@/lib/sandbox-frame/export-frame";
import { tokenizeCode, type HighlightLines } from "@/present/code-highlight";

export const HTML_INLINE_IMAGE_MAX_FILE_BYTES = 15 * 1024 * 1024;
export const HTML_INLINE_IMAGE_MAX_TOTAL_BYTES = 32 * 1024 * 1024;

const NAMED_COLORS = new Set(["gray", "brown", "red", "orange", "yellow", "green", "blue", "purple", "pink"]);
const HEX_COLOR_RE = /^#[0-9a-f]{6}$/i;
const SITE_UPLOAD_URL_RE = /^\/api\/uploads\//i;
const FONT_STYLE_ITALIC = 1;
const FONT_STYLE_BOLD = 2;
const FONT_STYLE_UNDERLINE = 4;
const FONT_STYLE_STRIKETHROUGH = 8;

type AssetMetaMap = ReadonlyMap<string, { fileName: string; size: number; mime: string }>;

export interface HtmlRenderDeps {
  assetDataUris?: ReadonlyMap<string, string>;
  theme?: "light" | "dark";
  highlightCode?: (lang: string, code: string) => Promise<HighlightLines | null>;
  renderMath?: (tex: string) => Promise<{ ok: true; html: string } | { ok: false; message: string }>;
  renderMermaid?: (code: string, theme: "light" | "dark") => Promise<{ ok: true; svg: string } | { ok: false; message: string }>;
}

function escapeHtml(text: string): string {
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function colorAttributes(textColor?: string, backgroundColor?: string): { classes: string[]; styles: string[] } {
  const classes: string[] = [];
  const styles: string[] = [];
  if (textColor) {
    if (NAMED_COLORS.has(textColor)) classes.push(`kn-tc-${textColor}`);
    else if (HEX_COLOR_RE.test(textColor)) styles.push(`color:${textColor}`);
  }
  if (backgroundColor) {
    if (NAMED_COLORS.has(backgroundColor)) classes.push(`kn-bg-${backgroundColor}`);
    else if (HEX_COLOR_RE.test(backgroundColor)) styles.push(`background-color:${backgroundColor}`);
  }
  return { classes, styles };
}

function blockStyleAttrs(block: ExportBlock, extraClasses: string[] = [], extraStyles: string[] = []): string {
  const { classes, styles } = colorAttributes(block.textColor, block.backgroundColor);
  classes.push(...extraClasses);
  if (block.textAlignment && block.textAlignment !== "left") styles.push(`text-align:${block.textAlignment}`);
  styles.push(...extraStyles);
  const parts: string[] = [];
  if (classes.length > 0) parts.push(`class="${classes.join(" ")}"`);
  if (styles.length > 0) parts.push(`style="${styles.join(";")}"`);
  return parts.length > 0 ? ` ${parts.join(" ")}` : "";
}

function resolveImageSrc(
  url: string,
  assetId: string | undefined,
  assetDataUris?: ReadonlyMap<string, string>,
): { kind: "src"; src: string } | { kind: "omitted" } {
  if (assetId) {
    const inlined = assetDataUris?.get(assetId.toLowerCase());
    if (inlined) return { kind: "src", src: inlined };
    return { kind: "omitted" };
  }
  if (!url || SITE_UPLOAD_URL_RE.test(url)) return { kind: "omitted" };
  return { kind: "src", src: url };
}

function renderInlines(
  inlines: readonly ExportInline[],
  assetDataUris?: ReadonlyMap<string, string>,
  assetMetaById?: AssetMetaMap,
): string {
  let out = "";
  for (const node of inlines) {
    if (node.type === "hardBreak") {
      out += "<br>";
      continue;
    }
    if (node.type === "wikilink") {
      out += `<span class="kn-wikilink">${escapeHtml(node.text)}</span>`;
      continue;
    }
    if (node.type === "link") {
      out += `<a href="${escapeHtml(node.href)}" target="_blank" rel="noopener noreferrer">${renderInlines(node.content, assetDataUris, assetMetaById)}</a>`;
      continue;
    }
    if (node.type === "inlineImage") {
      const resolved = resolveImageSrc(node.url, node.assetId, assetDataUris);
      if (resolved.kind === "omitted") {
        const meta = node.assetId ? assetMetaById?.get(node.assetId.toLowerCase()) : undefined;
        const label = meta?.fileName || node.alt || "Image";
        const sizeStr = meta ? ` (${formatFileSize(meta.size)})` : "";
        out += `<span class="kn-attachment-inline">${escapeHtml(label)}${escapeHtml(sizeStr)} — image not included</span>`;
        continue;
      }
      const w = node.width ? ` width="${node.width}"` : "";
      out += `<img class="kn-inline-img" src="${escapeHtml(resolved.src)}" alt="${escapeHtml(node.alt ?? "")}"${w}>`;
      continue;
    }
    let chunk = escapeHtml(node.text).replace(/\r?\n/g, "<br>");
    const s = node.styles;
    if (s) {
      if (s.code) chunk = `<code>${chunk}</code>`;
      if (s.bold) chunk = `<strong>${chunk}</strong>`;
      if (s.italic) chunk = `<em>${chunk}</em>`;
      if (s.underline) chunk = `<u>${chunk}</u>`;
      if (s.strike) chunk = `<s>${chunk}</s>`;
      const { classes, styles } = colorAttributes(s.textColor, s.backgroundColor);
      if (classes.length > 0 || styles.length > 0) {
        const cls = classes.length > 0 ? ` class="${classes.join(" ")}"` : "";
        const sty = styles.length > 0 ? ` style="${styles.join(";")}"` : "";
        chunk = `<span${cls}${sty}>${chunk}</span>`;
      }
    }
    out += chunk;
  }
  return out;
}

function renderHighlightTokens(lines: HighlightLines): string {
  return lines
    .map((line) =>
      line
        .map((token) => {
          const styles: string[] = [];
          if (token.color) styles.push(`color:${token.color}`);
          const fs = token.fontStyle;
          if (fs && fs > 0) {
            if (fs & FONT_STYLE_ITALIC) styles.push("font-style:italic");
            if (fs & FONT_STYLE_BOLD) styles.push("font-weight:bold");
            const dec: string[] = [];
            if (fs & FONT_STYLE_UNDERLINE) dec.push("underline");
            if (fs & FONT_STYLE_STRIKETHROUGH) dec.push("line-through");
            if (dec.length > 0) styles.push(`text-decoration:${dec.join(" ")}`);
          }
          const text = escapeHtml(token.content);
          return styles.length > 0 ? `<span style="${escapeHtml(styles.join(";"))}">${text}</span>` : text;
        })
        .join(""),
    )
    .join("\n");
}

function formatFileSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

interface RenderContext {
  assetDataUris?: ReadonlyMap<string, string>;
  assetMetaById: AssetMetaMap;
  allowFrameScripts: boolean;
  hasRunnableFrame: boolean;
  mermaidTheme: "light" | "dark";
  highlightCode?: HtmlRenderDeps["highlightCode"];
  renderMath?: HtmlRenderDeps["renderMath"];
  renderMermaid?: HtmlRenderDeps["renderMermaid"];
}

async function renderBlockList(
  blocks: readonly ExportBlock[],
  ir: ExportDocumentIr,
  ctx: RenderContext,
): Promise<string> {
  const parts: string[] = [];
  let i = 0;

  while (i < blocks.length) {
    const block = blocks[i]!;

    if (block.type === "bulletListItem" || block.type === "numberedListItem" || block.type === "checkListItem") {
      const listType = block.type;
      const tag = listType === "numberedListItem" ? "ol" : "ul";
      const startAttr = listType === "numberedListItem" && block.start && block.start > 1 ? ` start="${block.start}"` : "";
      const listClass = listType === "checkListItem" ? ' class="kn-checklist"' : "";
      const items: string[] = [];
      while (i < blocks.length && blocks[i]!.type === listType) {
        const item = blocks[i]!;
        const nested = item.children ? await renderBlockList(item.children, ir, ctx) : "";
        if (item.type === "checkListItem") {
          const check = `<input type="checkbox" disabled${item.checked ? " checked" : ""}>`;
          items.push(`<li${blockStyleAttrs(item)}>${check}<span>${renderInlines(item.content, ctx.assetDataUris, ctx.assetMetaById)}</span>${nested}</li>`);
        } else if (item.type === "bulletListItem" || item.type === "numberedListItem") {
          items.push(`<li${blockStyleAttrs(item)}>${renderInlines(item.content, ctx.assetDataUris, ctx.assetMetaById)}${nested}</li>`);
        }
        i += 1;
      }
      parts.push(`<${tag}${listClass}${startAttr}>${items.join("")}</${tag}>`);
      continue;
    }

    parts.push(await renderSingleBlock(block, ir, ctx));
    i += 1;
  }

  return parts.join("\n");
}

async function renderSingleBlock(
  block: ExportBlock,
  ir: ExportDocumentIr,
  ctx: RenderContext,
): Promise<string> {
  const nested = block.children ? `<div class="kn-children">${await renderBlockList(block.children, ir, ctx)}</div>` : "";

  switch (block.type) {
    case "heading": {
      const tag = `h${block.level}`;
      const content = renderInlines(block.content, ctx.assetDataUris, ctx.assetMetaById);
      if (block.isToggleable && nested) {
        return `<details class="kn-toggle" open><summary><${tag}${blockStyleAttrs(block)}>${content}</${tag}></summary>${nested}</details>`;
      }
      return `<${tag}${blockStyleAttrs(block)}>${content}</${tag}>${nested}`;
    }
    case "toggleListItem": {
      const content = renderInlines(block.content, ctx.assetDataUris, ctx.assetMetaById);
      return `<details class="kn-toggle" open><summary${blockStyleAttrs(block)}>${content}</summary>${nested}</details>`;
    }
    case "quote":
      return `<blockquote${blockStyleAttrs(block)}>${renderInlines(block.content, ctx.assetDataUris, ctx.assetMetaById)}${nested}</blockquote>`;
    case "divider":
      return `<hr>${nested}`;
    case "codeBlock": {
      const tokens = ctx.highlightCode ? await ctx.highlightCode(block.language, block.code) : null;
      const body = tokens ? renderHighlightTokens(tokens) : escapeHtml(block.code);
      const langBadge = block.language && block.language !== "text" ? `<div class="kn-code-lang">${escapeHtml(block.language)}</div>` : "";
      return `<div class="kn-code-wrap">${langBadge}<pre class="kn-code"><code>${body}</code></pre></div>${nested}`;
    }
    case "math": {
      const rendered = ctx.renderMath ? await ctx.renderMath(block.tex) : null;
      if (rendered?.ok) {
        return `<div class="kn-math">${rendered.html}</div>${nested}`;
      }
      return `<pre class="kn-code"><code>${escapeHtml(block.tex)}</code></pre>${nested}`;
    }
    case "mermaid": {
      const rendered = ctx.renderMermaid ? await ctx.renderMermaid(block.code, ctx.mermaidTheme) : null;
      if (rendered?.ok) {
        return `<div class="kn-mermaid">${rendered.svg}</div>${nested}`;
      }
      return `<pre class="kn-code"><code>${escapeHtml(block.code)}</code></pre>${nested}`;
    }
    case "frame": {
      if (block.tooLarge) {
        return `<div class="kn-attachment">HTML block omitted (exceeds size limit)</div>${nested}`;
      }
      const rendered = renderExportFrameBlock(block.html, block.height, ctx.allowFrameScripts);
      if (rendered.hasRunnable) ctx.hasRunnableFrame = true;
      return `${rendered.html}${nested}`;
    }
    case "table": {
      const headerRows = block.headerRows ?? 0;
      const headerCols = block.headerCols ?? 0;
      const rowsHtml = block.rows
        .map((row, rowIdx) => {
          const cellsHtml = row
            .map((cell: ExportTableCell, colIdx: number) => {
              const isHead = rowIdx < headerRows || colIdx < headerCols;
              const tag = isHead ? "th" : "td";
              const { classes, styles } = colorAttributes(cell.textColor, cell.backgroundColor);
              if (cell.textAlignment && cell.textAlignment !== "left") styles.push(`text-align:${cell.textAlignment}`);
              const attrs: string[] = [];
              if (cell.colspan && cell.colspan > 1) attrs.push(`colspan="${cell.colspan}"`);
              if (cell.rowspan && cell.rowspan > 1) attrs.push(`rowspan="${cell.rowspan}"`);
              if (classes.length > 0) attrs.push(`class="${classes.join(" ")}"`);
              if (styles.length > 0) attrs.push(`style="${styles.join(";")}"`);
              const attrStr = attrs.length > 0 ? ` ${attrs.join(" ")}` : "";
              return `<${tag}${attrStr}>${renderInlines(cell.content, ctx.assetDataUris, ctx.assetMetaById)}</${tag}>`;
            })
            .join("");
          return `<tr>${cellsHtml}</tr>`;
        })
        .join("");
      return `<div class="kn-table-wrap"><table>${rowsHtml}</table></div>${nested}`;
    }
    case "columnList": {
      const colsHtml = await Promise.all(
        block.columns.map(async (col) => {
          const inner = await renderBlockList(col.blocks, ir, ctx);
          return `<div class="kn-column" style="flex:${col.width} 1 0">${inner}</div>`;
        }),
      );
      return `<div class="kn-columns">${colsHtml.join("")}</div>${nested}`;
    }
    case "image": {
      const resolved = resolveImageSrc(block.url, block.assetId, ctx.assetDataUris);
      const caption = block.caption ? `<figcaption>${escapeHtml(block.caption)}</figcaption>` : "";
      if (resolved.kind === "omitted") {
        const meta = block.assetId ? ctx.assetMetaById.get(block.assetId.toLowerCase()) : undefined;
        const label = meta?.fileName || block.name || block.caption || "Image";
        const sizeStr = meta ? ` (${formatFileSize(meta.size)})` : "";
        return `<figure class="kn-figure"><div class="kn-attachment"><strong>${escapeHtml(label)}</strong>${escapeHtml(sizeStr)} — Image not included in exported file</div>${caption}</figure>${nested}`;
      }
      const wStyle = block.previewWidth ? ` style="max-width:${block.previewWidth}px"` : "";
      return `<figure class="kn-figure"><img src="${escapeHtml(resolved.src)}" alt="${escapeHtml(block.caption ?? block.name ?? "")}"${wStyle}>${caption}</figure>${nested}`;
    }
    case "audio":
    case "video":
    case "file": {
      const meta = block.assetId ? ctx.assetMetaById.get(block.assetId.toLowerCase()) : undefined;
      const name = block.name ?? meta?.fileName ?? block.type;
      const sizeStr = meta ? ` (${formatFileSize(meta.size)})` : "";
      const caption = block.caption ? `<div class="kn-caption">${escapeHtml(block.caption)}</div>` : "";
      return `<div class="kn-attachment"><strong>${escapeHtml(name)}</strong>${escapeHtml(sizeStr)}${caption}</div>${nested}`;
    }
    case "paragraph": {
      const content = renderInlines(block.content, ctx.assetDataUris, ctx.assetMetaById);
      return `<p${blockStyleAttrs(block)}>${content || "&nbsp;"}</p>${nested}`;
    }
    default:
      return nested;
  }
}

const EXPORT_HTML_CSS = `
:root {
  color-scheme: light dark;
  --bg: #ffffff;
  --fg: #1c1917;
  --muted: #57534e;
  --border: #e7e5e4;
  --surface: #f5f5f4;
  --link: #2563eb;
  --code-foreground: #1c1917;
  --code-background: #f5f5f4;
  --code-token-constant: #0550ae;
  --code-token-string: #0a3069;
  --code-token-comment: #6e7781;
  --code-token-keyword: #cf222e;
  --code-token-parameter: #24292f;
  --code-token-function: #8250df;
  --code-token-string-expression: #116329;
  --code-token-punctuation: #24292f;
  --code-token-link: #0a3069;
}
@media (prefers-color-scheme: dark) {
  :root {
    --bg: #141413;
    --fg: #f5f5f4;
    --muted: #a8a29e;
    --border: #292524;
    --surface: #1c1917;
    --link: #60a5fa;
    --code-foreground: #e7e5e4;
    --code-background: #1c1917;
    --code-token-constant: #79c0ff;
    --code-token-string: #a5d6ff;
    --code-token-comment: #8b949e;
    --code-token-keyword: #ff7b72;
    --code-token-parameter: #e6edf3;
    --code-token-function: #d2a8ff;
    --code-token-string-expression: #7ee787;
    --code-token-punctuation: #e6edf3;
    --code-token-link: #a5d6ff;
  }
}
* { box-sizing: border-box; }
body {
  margin: 0;
  padding: 2.5rem 1.25rem 4rem;
  background: var(--bg);
  color: var(--fg);
  font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", "Noto Sans TC", "PingFang TC", "Microsoft JhengHei", sans-serif;
  font-size: 16px;
  line-height: 1.7;
}
main { max-width: 820px; margin: 0 auto; }
h1.kn-title { font-size: 2rem; line-height: 1.25; margin: 0 0 1.5rem; padding-bottom: 0.5rem; border-bottom: 1px solid var(--border); }
h1, h2, h3, h4, h5, h6 { line-height: 1.3; margin: 1.5em 0 0.5em; }
p { margin: 0.5em 0; }
a { color: var(--link); text-decoration: underline; }
.kn-wikilink { border-bottom: 1px dashed var(--muted); }
blockquote { margin: 0.75em 0; padding: 0.25em 1em; border-left: 3px solid var(--border); color: var(--muted); }
hr { border: 0; border-top: 1px solid var(--border); margin: 1.5em 0; }
ul, ol { margin: 0.5em 0; padding-left: 1.5em; }
ul.kn-checklist { list-style: none; padding-left: 0.25em; }
ul.kn-checklist li { display: flex; gap: 0.5em; align-items: flex-start; }
ul.kn-checklist input[type="checkbox"] { margin-top: 0.35em; }
code { font-family: ui-monospace, SFMono-Regular, Menlo, Monaco, Consolas, monospace; font-size: 0.9em; background: var(--surface); padding: 0.12em 0.35em; border-radius: 4px; }
.kn-code-wrap { margin: 0.9em 0; border: 1px solid var(--border); border-radius: 8px; overflow: hidden; background: var(--code-background); }
.kn-code-lang { font-size: 0.75rem; color: var(--muted); padding: 0.35rem 0.75rem; border-bottom: 1px solid var(--border); }
pre.kn-code { margin: 0; padding: 0.85rem 1rem; overflow-x: auto; color: var(--code-foreground); background: var(--code-background); }
pre.kn-code code { background: transparent; padding: 0; font-size: 0.875rem; }
.kn-math { margin: 1em 0; padding: 0.5em; overflow-x: auto; text-align: center; max-height: 75vh; }
.kn-math math { font-size: 1.15em; }
.kn-mermaid { margin: 1em 0; overflow-x: auto; text-align: center; }
.kn-mermaid svg { max-width: 100%; height: auto; }
.kn-frame-wrap { margin: 1em 0; }
.kn-frame-bar { display: flex; justify-content: flex-end; margin-bottom: 0.35rem; }
.kn-frame-btn { font: inherit; font-size: 0.8rem; line-height: 1.2; padding: 0.25rem 0.6rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); color: var(--fg); cursor: pointer; }
.kn-frame-btn:hover { opacity: 0.85; }
.kn-frame-badge { font-size: 0.75rem; color: var(--muted); padding: 0.15rem 0.5rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); }
.kn-frame { display: block; width: 100%; border: 1px solid var(--border); border-radius: 8px; background: #fff; }
.kn-table-wrap { margin: 1em 0; overflow-x: auto; }
table { border-collapse: collapse; width: 100%; }
th, td { border: 1px solid var(--border); padding: 0.5rem 0.75rem; vertical-align: top; text-align: left; }
th { background: var(--surface); font-weight: 600; }
.kn-columns { display: flex; gap: 1.25rem; margin: 0.9em 0; align-items: flex-start; }
.kn-column { min-width: 0; }
@media (max-width: 640px) { .kn-columns { flex-direction: column; } }
.kn-children { margin-left: 1.5rem; }
.kn-toggle > summary { cursor: pointer; }
.kn-figure { margin: 1em 0; }
.kn-figure img { max-width: 100%; height: auto; border-radius: 6px; display: block; }
.kn-figure figcaption, .kn-caption { font-size: 0.875rem; color: var(--muted); margin-top: 0.35rem; }
.kn-inline-img { max-width: 100%; height: auto; vertical-align: middle; border-radius: 4px; }
.kn-attachment { margin: 0.75em 0; padding: 0.6rem 0.85rem; border: 1px solid var(--border); border-radius: 6px; background: var(--surface); font-size: 0.9rem; }
.kn-attachment-inline { display: inline-block; padding: 0.1rem 0.4rem; border: 1px solid var(--border); border-radius: 4px; background: var(--surface); font-size: 0.85em; color: var(--muted); }
.kn-tc-gray { color: #787774; } .kn-tc-brown { color: #9f6b53; } .kn-tc-red { color: #d44c47; } .kn-tc-orange { color: #d9730d; }
.kn-tc-yellow { color: #cb912f; } .kn-tc-green { color: #448361; } .kn-tc-blue { color: #337ea9; } .kn-tc-purple { color: #9065b0; } .kn-tc-pink { color: #c14c8a; }
.kn-bg-gray { background-color: #f1f1ef; } .kn-bg-brown { background-color: #f4eeee; } .kn-bg-red { background-color: #fdebec; } .kn-bg-orange { background-color: #fbecdd; }
.kn-bg-yellow { background-color: #fbf3db; } .kn-bg-green { background-color: #edf3ec; } .kn-bg-blue { background-color: #e7f3f8; } .kn-bg-purple { background-color: #f6f3f9; } .kn-bg-pink { background-color: #faf1f5; }
@media (prefers-color-scheme: dark) {
  .kn-bg-gray { background-color: #2f2f2f; } .kn-bg-brown { background-color: #4a3228; } .kn-bg-red { background-color: #522e2a; } .kn-bg-orange { background-color: #5c3b23; }
  .kn-bg-yellow { background-color: #564328; } .kn-bg-green { background-color: #243d30; } .kn-bg-blue { background-color: #143a4e; } .kn-bg-purple { background-color: #3c2d49; } .kn-bg-pink { background-color: #4e2c3c; }
}
@media print {
  body { padding: 0; background: #fff; color: #000; }
  main { max-width: none; }
  .kn-frame-bar { display: none; }
}
`.trim();

/** Renders a structured Export IR v1 document into a standalone, offline-readable HTML5 string. */
export async function renderExportIrToHtml(ir: ExportDocumentIr, deps: HtmlRenderDeps = {}): Promise<string> {
  const assetMetaById = new Map(ir.assets.map((a) => [a.id.toLowerCase(), a]));
  const allowFrameScripts = frameRunAllowed("member", ir.frameScripts);
  const mermaidTheme: "light" | "dark" = deps.theme === "dark" ? "dark" : "light";
  const ctx: RenderContext = {
    assetDataUris: deps.assetDataUris,
    assetMetaById,
    allowFrameScripts,
    hasRunnableFrame: false,
    mermaidTheme,
    highlightCode: deps.highlightCode ?? tokenizeCode,
    renderMath: deps.renderMath ?? renderMathMathML,
    renderMermaid: deps.renderMermaid ?? renderMermaid,
  };

  const bodyHtml = await renderBlockList(ir.blocks, ir, ctx);

  const title = ir.title.trim() || "Untitled";
  const lines = [
    "<!doctype html>",
    '<html lang="zh-Hant">',
    "<head>",
    '<meta charset="utf-8">',
    '<meta http-equiv="Content-Security-Policy" content="frame-src \'none\'">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    `<title>${escapeHtml(title)}</title>`,
    `<style>${EXPORT_HTML_CSS}</style>`,
    "</head>",
    "<body>",
    "<main>",
    `<h1 class="kn-title">${escapeHtml(title)}</h1>`,
    bodyHtml,
    "</main>",
  ];
  if (ctx.hasRunnableFrame) {
    lines.push(`<script>${EXPORT_FRAME_TOGGLE_SCRIPT}</script>`);
  }
  lines.push("</body>", "</html>", "");
  return lines.join("\n");
}

function bytesToBase64(bytes: Uint8Array): string {
  let binary = "";
  const chunk = 0x8000;
  for (let i = 0; i < bytes.length; i += chunk) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunk));
  }
  return btoa(binary);
}

/** Fetches owned image assets referenced in the IR up to the inline byte cap and returns a map of `assetId -> data:<mime>;base64,...`. */
export async function inlineExportImages(ir: ExportDocumentIr): Promise<Map<string, string>> {
  const result = new Map<string, string>();
  let totalBytes = 0;
  for (const asset of ir.assets) {
    if (!asset.mime.toLowerCase().startsWith("image/")) continue;
    if (asset.size > HTML_INLINE_IMAGE_MAX_FILE_BYTES) continue;
    if (totalBytes + asset.size > HTML_INLINE_IMAGE_MAX_TOTAL_BYTES) continue;
    try {
      const res = await fetch(`/api/uploads/${encodeURIComponent(asset.id)}`, { method: "GET", credentials: "same-origin" });
      if (!res.ok) continue;
      const buf = new Uint8Array(await res.arrayBuffer());
      if (buf.byteLength > HTML_INLINE_IMAGE_MAX_FILE_BYTES) continue;
      if (totalBytes + buf.byteLength > HTML_INLINE_IMAGE_MAX_TOTAL_BYTES) continue;
      totalBytes += buf.byteLength;
      result.set(asset.id.toLowerCase(), `data:${asset.mime};base64,${bytesToBase64(buf)}`);
    } catch {
      // Uninlined images fall back to a named placeholder instead of a broken /api/uploads/ link.
    }
  }
  return result;
}
