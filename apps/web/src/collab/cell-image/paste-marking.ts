import { markdownToHTML } from "@blocknote/core";
import { markCellImagesInHtml } from "@knotebook/shared";

interface MarkablePasteEditor {
  pasteHTML(html: string, raw?: boolean): void;
  pasteMarkdown(markdown: string): void;
}

// A marking failure must not lose the paste: the unmarked string pastes as it did before.
export function markOrKeep(html: string): string {
  try {
    return markCellImagesInHtml(html);
  } catch {
    return html;
  }
}

export function htmlHasCellImages(data: DataTransfer | null): boolean {
  if (!data || !Array.from(data.types ?? []).includes("text/html")) return false;
  try {
    const html = data.getData("text/html");
    return markCellImagesInHtml(html) !== html;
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
