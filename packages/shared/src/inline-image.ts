// Only renderHTML/render/toExternalHTML and the marking functions touch document; importing doesn't touch the DOM.
// Changing the node name, a prop or a default changes the note schema: bump NOTE_SCHEMA_VERSION.
import { createInlineContentSpecFromTipTapNode, type InlineContentSpec } from "@blocknote/core";
import { Node } from "@tiptap/core";
import { isSafeMediaUrl, safeMediaUrl } from "./media-url.js";
import { clampSizePx } from "./note-sizes.js";

export const INLINE_IMAGE_TYPE = "inlineImage";
export const INLINE_IMAGE_DEFAULT_WIDTH = 160;
export const CELL_IMAGE_ATTR = "data-inline-content-type";
export const CELL_IMAGE_PENDING_ATTR = "data-kb-pending";

export const inlineImagePropSchema = {
  url: { default: "" },
  name: { default: "" },
  width: { default: INLINE_IMAGE_DEFAULT_WIDTH },
  uploadKey: { default: "" },
} as const;

export interface InlineImageAttrs { url: string; name: string; width: number; uploadKey: string }

const CELL_IMAGE_SELECTOR = `img[${CELL_IMAGE_ATTR}="${INLINE_IMAGE_TYPE}"]`;
const CELL_IMG_SELECTOR = "td img, th img";

function parseWidth(el: HTMLElement): number {
  return clampSizePx(Number(el.getAttribute("width"))) ?? INLINE_IMAGE_DEFAULT_WIDTH;
}

export function inlineImageDom(attrs: Pick<InlineImageAttrs, "url" | "name" | "width">, base: string, doc: Document = document): HTMLElement {
  if (attrs.url === "") {
    const span = doc.createElement("span");
    span.setAttribute(CELL_IMAGE_ATTR, INLINE_IMAGE_TYPE);
    span.setAttribute(CELL_IMAGE_PENDING_ATTR, "");
    return span;
  }
  const img = doc.createElement("img");
  img.setAttribute(CELL_IMAGE_ATTR, INLINE_IMAGE_TYPE);
  img.setAttribute("src", safeMediaUrl(attrs.url, base));
  img.setAttribute("width", String(attrs.width));
  if (attrs.name !== "") img.setAttribute("alt", attrs.name);
  return img;
}

export function createInlineImageNode(base: string): Node {
  return Node.create({
    name: INLINE_IMAGE_TYPE,
    inline: true,
    group: "inline",
    atom: true,
    // createInlineContentSpec makes content:"none" nodes unselectable; delete, blank-click and the zoom button rely on a NodeSelection.
    selectable: true,
    draggable: false,
    marks: "",
    addAttributes() {
      // Tiptap applies each attribute's parseHTML over the rule's getAttrs result, so values are parsed here.
      return {
        url: { default: "", parseHTML: (el: HTMLElement) => el.getAttribute("src") ?? "", renderHTML: () => ({}) },
        name: { default: "", parseHTML: (el: HTMLElement) => el.getAttribute("alt") ?? "", renderHTML: () => ({}) },
        width: { default: INLINE_IMAGE_DEFAULT_WIDTH, parseHTML: parseWidth, renderHTML: () => ({}) },
        // Never read from HTML: a pasted attribute must not pose as an upload in progress.
        uploadKey: { default: "", parseHTML: () => "", renderHTML: () => ({}) },
      };
    },
    parseHTML() {
      return [
        {
          tag: CELL_IMAGE_SELECTOR,
          priority: 1000,
          getAttrs: (el: HTMLElement) => {
            const src = el.getAttribute("src") ?? "";
            if (src.trim() === "") return false;
            // data: would put the whole file into the note. Judged by the parsed scheme because URL parsing, like the
            // browser, ignores case and drops tabs and newlines inside it; the base only lets relative URLs parse.
            let scheme = "";
            try { scheme = new URL(src, "http://localhost/").protocol; } catch { /* unparseable: not a data: URL */ }
            return scheme === "data:" ? false : {};
          },
        },
      ];
    },
    renderHTML({ node }) {
      return { dom: inlineImageDom(node.attrs as InlineImageAttrs, base) };
    },
  });
}

export type InlineImageConfig = { type: typeof INLINE_IMAGE_TYPE; propSchema: typeof inlineImagePropSchema; content: "none" };

// The tiptap Node type carries `name: string`, so the type literal and "none" are restated here.
export function createInlineImageSpec(base: string, node: Node = createInlineImageNode(base)): InlineContentSpec<InlineImageConfig> {
  return createInlineContentSpecFromTipTapNode(node, inlineImagePropSchema, {
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote passes untyped inline content here
    render: (ic: any) => ({ dom: inlineImageDom(ic.props, base) }),
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- same as above
    toExternalHTML: (ic: any) => ({ dom: inlineImageDom(ic.props, base) }),
  }) as InlineContentSpec<InlineImageConfig>;
}

export function isCellImageElement(el: Element): boolean {
  return el.matches(CELL_IMAGE_SELECTOR);
}

function mark(img: Element): boolean {
  if (img.getAttribute(CELL_IMAGE_ATTR) === INLINE_IMAGE_TYPE) return false;
  img.setAttribute(CELL_IMAGE_ATTR, INLINE_IMAGE_TYPE);
  return true;
}

export function markCellImages(root: Element): boolean {
  let changed = false;
  for (const img of root.querySelectorAll(CELL_IMG_SELECTOR)) if (mark(img)) changed = true;
  return changed;
}

const isTinyDimension = (v: string | null): boolean => {
  if (v === null || v.trim() === "") return false;
  const n = Number(v.trim());
  return Number.isFinite(n) && n <= 2;
};

/** A spacer or tracking pixel: a `width` or `height` attribute of 2 or less. */
export function isTinyImage(img: Element): boolean {
  return isTinyDimension(img.getAttribute("width")) || isTinyDimension(img.getAttribute("height"));
}

// Spacer and tracking pixels would otherwise become 32px blank cell images. An address writes would refuse (`file:` from a
// desktop app's HTML, `javascript:`) is left unmarked, so the parse rule drops the image instead of storing a broken one.
// `base` resolves relative addresses, as for isSafeMediaUrl.
export function markCellImagesInHtml(html: string, base: string): string {
  // Not the live document: `<img onerror>` would fire and images would start loading.
  const body = document.implementation.createHTMLDocument("").body;
  body.innerHTML = html;
  let changed = false;
  for (const img of body.querySelectorAll(CELL_IMG_SELECTOR)) {
    if (isTinyImage(img)) continue;
    if (!isSafeMediaUrl(img.getAttribute("src") ?? "", base)) continue;
    if (mark(img)) changed = true;
  }
  return changed ? body.innerHTML : html;
}
