import { markdownToHTML } from "@blocknote/core";
import { CELL_IMAGE_ATTR, INLINE_IMAGE_TYPE, markCellImagesInHtml, relativizeSiteUploads } from "@knotebook/shared";

interface MarkablePasteEditor {
  pasteHTML(html: string, raw?: boolean): void;
  pasteMarkdown(markdown: string): void;
}

// Browsers make `src` absolute when they copy rendered pages, but the public page and note copies only recognise `/api/uploads/<id>`.
// Same rule as the agent write path, so only this site's own upload URLs change.
export function relativizeCellImageUploads(html: string): string {
  if (!html.includes("/api/uploads/")) return html;
  const origin = new URL(document.baseURI).origin;
  // Not the live document: `<img onerror>` would fire and images would start loading.
  const body = document.implementation.createHTMLDocument("").body;
  body.innerHTML = html;
  let changed = false;
  for (const img of body.querySelectorAll(`img[${CELL_IMAGE_ATTR}="${INLINE_IMAGE_TYPE}"]`)) {
    const src = img.getAttribute("src") ?? "";
    const [relative] = relativizeSiteUploads([{ props: { url: src } }], origin);
    if (relative!.props.url !== src) {
      img.setAttribute("src", relative!.props.url);
      changed = true;
    }
  }
  return changed ? body.innerHTML : html;
}

// A marking failure must not lose the paste: the unmarked string pastes as it did before.
export function markOrKeep(html: string): string {
  let marked: string;
  try {
    marked = markCellImagesInHtml(html, document.baseURI);
  } catch {
    return html;
  }
  try {
    return relativizeCellImageUploads(marked);
  } catch {
    return marked;
  }
}

export function htmlHasCellImages(data: DataTransfer | null): boolean {
  if (!data || !Array.from(data.types ?? []).includes("text/html")) return false;
  try {
    const html = data.getData("text/html");
    return markCellImagesInHtml(html, document.baseURI) !== html;
  } catch {
    return false;
  }
}

// Only valid because BlockNote's default paste is synchronous and calls these methods on this same instance.
export function withCellImageMarking<T>(editor: MarkablePasteEditor, run: () => T): T {
  const proto = Object.getPrototypeOf(editor) as Partial<MarkablePasteEditor> | null;
  const origPasteHTML = proto?.pasteHTML;
  // Own methods mean an outer call is already wrapping: wrapping again would delete the outer wrappers on return, unmarking the rest of its paste.
  if (typeof origPasteHTML !== "function" || Object.hasOwn(editor, "pasteHTML") || Object.hasOwn(editor, "pasteMarkdown")) return run();

  // BlockNote parses pasted HTML and markdown into blocks before ProseMirror's paste hooks run, so table-cell images must be marked here.
  // The prototype methods read `this._exportManager`, hence `.call(editor, …)`; `pasteMarkdown` doesn't go through `editor.pasteHTML`, so it is wrapped too.
  editor.pasteHTML = (html: string, raw?: boolean) =>
    raw ? origPasteHTML.call(editor, html, true) : origPasteHTML.call(editor, markOrKeep(html), false);
  editor.pasteMarkdown = (markdown: string) => origPasteHTML.call(editor, markOrKeep(markdownToHTML(markdown)), false);
  try {
    return run();
  } finally {
    // Deleting the own properties falls back to the prototype; assigning the originals back would leave own properties behind.
    delete (editor as Partial<MarkablePasteEditor>).pasteHTML;
    delete (editor as Partial<MarkablePasteEditor>).pasteMarkdown;
  }
}
