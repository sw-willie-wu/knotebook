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

// Leaves out the marking an outer wrapper already does, and puts back exactly what was there (own or inherited), so the
// outer wrappers are still in place when this returns.
function withPrepareOnly<T>(editor: MarkablePasteEditor, run: () => T, prepare: (html: string) => string): T {
  const pasteHTML = editor.pasteHTML;
  const pasteMarkdown = editor.pasteMarkdown;
  if (typeof pasteHTML !== "function") return run();
  const ownHTML = Object.getOwnPropertyDescriptor(editor, "pasteHTML");
  const ownMarkdown = Object.getOwnPropertyDescriptor(editor, "pasteMarkdown");
  editor.pasteHTML = (html: string, raw?: boolean) => (raw ? pasteHTML.call(editor, html, true) : pasteHTML.call(editor, prepare(html), false));
  editor.pasteMarkdown = (markdown: string) => {
    const html = markdownToHTML(markdown);
    const prepared = prepare(html);
    // Only a changed paste has to go through `pasteHTML`; otherwise the editor's own markdown method still runs.
    return prepared === html ? pasteMarkdown.call(editor, markdown) : pasteHTML.call(editor, prepared, false);
  };
  try {
    return run();
  } finally {
    const target = editor as Partial<MarkablePasteEditor>;
    if (ownHTML) Object.defineProperty(editor, "pasteHTML", ownHTML);
    else delete target.pasteHTML;
    if (ownMarkdown) Object.defineProperty(editor, "pasteMarkdown", ownMarkdown);
    else delete target.pasteMarkdown;
  }
}

// Only valid because BlockNote's default paste is synchronous and calls these methods on this same instance.
// `prepare` rewrites the HTML just before the marking, so it too sees every non-raw paste and only those.
export function withCellImageMarking<T>(editor: MarkablePasteEditor, run: () => T, prepare: (html: string) => string = (html) => html): T {
  const proto = Object.getPrototypeOf(editor) as Partial<MarkablePasteEditor> | null;
  const origPasteHTML = proto?.pasteHTML;
  // Own methods mean an outer call is already wrapping: wrapping again would delete the outer wrappers on return, unmarking the rest of its paste.
  if (typeof origPasteHTML !== "function" || Object.hasOwn(editor, "pasteHTML") || Object.hasOwn(editor, "pasteMarkdown")) {
    return withPrepareOnly(editor, run, prepare);
  }

  // BlockNote parses pasted HTML and markdown into blocks before ProseMirror's paste hooks run, so table-cell images must be marked here.
  // The prototype methods read `this._exportManager`, hence `.call(editor, …)`; `pasteMarkdown` doesn't go through `editor.pasteHTML`, so it is wrapped too.
  editor.pasteHTML = (html: string, raw?: boolean) =>
    raw ? origPasteHTML.call(editor, html, true) : origPasteHTML.call(editor, markOrKeep(prepare(html)), false);
  editor.pasteMarkdown = (markdown: string) => origPasteHTML.call(editor, markOrKeep(prepare(markdownToHTML(markdown))), false);
  try {
    return run();
  } finally {
    // Deleting the own properties falls back to the prototype; assigning the originals back would leave own properties behind.
    delete (editor as Partial<MarkablePasteEditor>).pasteHTML;
    delete (editor as Partial<MarkablePasteEditor>).pasteMarkdown;
  }
}
