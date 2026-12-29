import { COLUMN_BLOCK_TYPES, COLUMN_TYPE } from "./columns.js";
import { UPLOAD_PATH_RE, isSafeMediaUrl, siteUploadPath } from "./media-url.js";
import { PLAINTEXT_TAG } from "./note-markdown-guards.js";
import { mapBlocksCow, syntaxCheckRoot } from "./note-markdown-write.js";
import { isInlineImage, isRec, mapTableCellInlines, tableCellInlines } from "./table-cells.js";

type Rec = Record<string, unknown>;

const MEDIA_TYPES = new Set<unknown>(["image", "video", "audio", "file"]);

// Markdown and the HTML parser rewrite an address (`圖.png` becomes `%E5%9C%96.png`), so addresses are compared parsed.
function resolved(address: string, base: string): string {
  try {
    return new URL(address, base).href;
  } catch {
    return address;
  }
}

const addressOf = (n: Rec): string => (isRec(n.props) && typeof n.props.url === "string" ? n.props.url : "");
const childrenOf = (b: Rec): unknown[] => (Array.isArray(b.children) ? b.children : []);
const codeOf = (b: Rec, prop: string): string => (isRec(b.props) && typeof b.props[prop] === "string" ? b.props[prop] : "");

function eachBlock(blocks: readonly unknown[], visit: (b: Rec) => void): void {
  for (const b of blocks) {
    if (!isRec(b)) continue;
    visit(b);
    eachBlock(childrenOf(b), visit);
  }
}

/**
 * Removes every image, video, audio and file whose address isn't `/api/uploads/<uuid>`; `dropped` leaves out those without an address.
 * Expects addresses of this site already made relative (`relativizeSiteUploads`).
 * `keep`: outside addresses that were in the text being replaced, as `outsideMediaUrls` gives them for the same `base`.
 * Copy-on-write: with nothing to change it returns the same array.
 */
export function dropOutsideMedia<B>(blocks: B[], base: string, keep?: ReadonlySet<string>): { blocks: B[]; dropped: number } {
  let dropped = 0;
  const removes = (n: Rec): boolean => {
    const address = addressOf(n);
    if (address === "") return true;
    if (UPLOAD_PATH_RE.test(address) || keep?.has(resolved(address, base))) return false;
    dropped += 1;
    return true;
  };
  const walk = (list: unknown[]): unknown[] => {
    const out: unknown[] = [];
    let changed = false;
    for (const orig of list) {
      if (!isRec(orig)) {
        out.push(orig);
        continue;
      }
      const removed = MEDIA_TYPES.has(orig.type) && removes(orig);
      const before = childrenOf(orig);
      const kids = walk(before);
      if (removed) {
        out.push(...kids);
        changed = true;
        continue;
      }
      let next = mapTableCellInlines(orig, inline => {
        const left = inline.filter(n => !isInlineImage(n) || !removes(n));
        return left.length === inline.length ? inline : left;
      });
      if (kids !== before) {
        // The note schema doesn't allow a column without a block.
        const children = orig.type === COLUMN_TYPE && kids.length === 0 ? [{ type: "paragraph", content: [], children: [] }] : kids;
        next = { ...next, children };
      }
      if (next !== orig) changed = true;
      out.push(next);
    }
    return changed ? out : list;
  };
  const result = walk(blocks) as B[];
  return { blocks: result, dropped };
}

export function outsideMediaUrls(blocks: readonly unknown[], base: string): Set<string> {
  const urls = new Set<string>();
  const add = (n: Rec) => {
    const address = addressOf(n);
    if (address !== "" && !UPLOAD_PATH_RE.test(address)) urls.add(resolved(address, base));
  };
  eachBlock(blocks, b => {
    if (MEDIA_TYPES.has(b.type)) add(b);
    for (const inline of tableCellInlines(b)) inline.filter(isInlineImage).forEach(add);
  });
  return urls;
}

// The fragment tells it from an `about:blank` stored in a note, which the replaced text may lend.
const NOTHING_TO_LOAD = "about:blank#outside";
const READ_MEDIA = "img, video, audio, embed";
const LOADING_ATTRIBUTES = ["srcset", "imagesrcset", "poster", "data", "background", "srcdoc", "xlink:href"];
const LOADING_STYLE = /url|image|src|\\/i;
const SVG_NAMESPACE = "http://www.w3.org/2000/svg";

/** Returns whether anything changed and how many cell images were removed. */
function stopLoads(root: Element, base: string, keep: ReadonlySet<string>): { changed: boolean; removedCellImages: number } {
  let changed = false;
  let removedCellImages = 0;
  const strip = (el: Element, name: string) => {
    if (!el.hasAttribute(name)) return;
    el.removeAttribute(name);
    changed = true;
  };
  const origin = new URL(base).origin;
  const allowed = (address: string): boolean => {
    const href = resolved(address, base);
    return address === "" || address === NOTHING_TO_LOAD || keep.has(href) || siteUploadPath(href, origin) !== null;
  };
  for (const el of Array.from(root.querySelectorAll("*"))) {
    if (el.namespaceURI === SVG_NAMESPACE) {
      for (const name of el.getAttributeNames()) strip(el, name);
      continue;
    }
    for (const name of LOADING_ATTRIBUTES) strip(el, name);
    if (el.localName === "link") strip(el, "href");
    if (LOADING_STYLE.test(el.getAttribute("style") ?? "")) strip(el, "style");
    if (!el.matches(READ_MEDIA)) {
      strip(el, "src");
      continue;
    }
    const src = el.getAttribute("src") ?? "";
    if (allowed(src)) continue;
    if (el.matches("td img, th img")) {
      // A cell image has to have an http address, so it can't hold the placeholder; other schemes stay for that check to refuse.
      if (!isSafeMediaUrl(src, base)) continue;
      el.remove();
      removedCellImages += 1;
    } else {
      el.setAttribute("src", NOTHING_TO_LOAD);
    }
    changed = true;
  }
  return { changed, removedCellImages };
}

/**
 * For HTML about to go into `tryParseHTMLToBlocks`, which moves the contents of list items and `<details>` into the live document,
 * where media starts loading. Outside media keeps its element but gets an address that loads nothing, so `dropOutsideMedia` still
 * removes and counts it; outside cell images are removed here. `keep` as in `dropOutsideMedia`. Null: the HTML can't be made safe.
 */
export function withoutOutsideLoads(html: string, base: string, keep: ReadonlySet<string>): { html: string; removedCellImages: number } | null {
  let out = html;
  let removedCellImages = 0;
  // Serialized HTML can parse into a different tree, so only HTML that needed no change when parsed again is returned.
  for (let i = 0; i < 4; i++) {
    const root = syntaxCheckRoot(out);
    const pass = stopLoads(root, base, keep);
    if (!pass.changed) return { html: out, removedCellImages };
    // Text after `<plaintext>` doesn't survive serializing.
    if (PLAINTEXT_TAG.test(out)) return null;
    removedCellImages += pass.removedCellImages;
    out = root.innerHTML;
  }
  return null;
}

// Errs on the side of code: image shapes, addresses, init directives, front matter, HTML tags with attributes and escapes in styles can all load something.
// The front matter part stays on one line: `^\s*` would start again at every blank line, which is quadratic.
const DIAGRAM_CAN_LOAD =
  /@\{|\/\/|\b(url|src|image|image-set|cross-fade)\s*\(|%%\{|^[^\S\r\n\u2028\u2029]*---|<\s*(img|image|svg|iframe|a|style)\b|\bimg\b|<[a-z][^\s<>/]*[\s/]+[^\s<>/]|\b(style|classDef|linkStyle)\b.*\\/im;

function toCodeBlock(b: Rec, language: string, source: string): Rec {
  // The id stays: the preview pairs blocks by id.
  return {
    ...(typeof b.id === "string" ? { id: b.id } : {}),
    type: "codeBlock",
    props: { language },
    content: source === "" ? [] : [{ type: "text", text: source, styles: {} }],
    children: childrenOf(b),
  };
}

// A fence turns CRLF into LF and loses one trailing line break, so an unchanged diagram doesn't come back character for character.
const fenced = (source: string): string => source.replace(/\r\n?/g, "\n").replace(/\n$/, "");

export function diagramSources(blocks: readonly unknown[]): Set<string> {
  const sources = new Set<string>();
  eachBlock(blocks, b => {
    if (b.type === "mermaid") sources.add(codeOf(b, "code"));
  });
  return sources;
}

/** `keep`: diagram sources that were in the text being replaced. Copy-on-write like `dropOutsideMedia`. */
export function codeForLoadingDiagrams<B>(blocks: B[], keep?: ReadonlySet<string>): B[] {
  const kept = new Set([...(keep ?? [])].map(fenced));
  return mapBlocksCow(blocks, b => {
    if (b.type !== "mermaid") return b;
    const source = codeOf(b, "code");
    if (!DIAGRAM_CAN_LOAD.test(source) || kept.has(fenced(source))) return b;
    // Not `mermaid`: a block tagged so becomes a diagram again on the next Markdown round trip.
    return toCodeBlock(b, "text", source);
  });
}

export function frameSources(blocks: readonly unknown[]): Set<string> {
  const sources = new Set<string>();
  eachBlock(blocks, b => {
    if (b.type === "frame") sources.add(codeOf(b, "html"));
  });
  return sources;
}

/** `keep`: the HTML of frames that were in the text being replaced. Copy-on-write like `dropOutsideMedia`. */
export function framesToCode<B>(blocks: B[], keep?: ReadonlySet<string>): B[] {
  const kept = new Set([...(keep ?? [])].map(fenced));
  return mapBlocksCow(blocks, b => (b.type === "frame" && !kept.has(fenced(codeOf(b, "html"))) ? toCodeBlock(b, "html", codeOf(b, "html")) : b));
}

/** True for no blocks too. A column row counts as empty when everything in its columns is. */
export function onlyEmptyParagraphs(blocks: readonly unknown[]): boolean {
  return blocks.every(b => {
    if (!isRec(b)) return false;
    if (b.type === "paragraph" ? Array.isArray(b.content) && b.content.length > 0 : !COLUMN_BLOCK_TYPES.has(b.type as string)) return false;
    return onlyEmptyParagraphs(childrenOf(b));
  });
}
