import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYXmlFragment } from "@blocknote/core/yjs";
import { INLINE_IMAGE_TYPE, YDOC_FRAGMENT, type InlineImageAttrs, type UploadResponseDto } from "@knotebook/shared";
import { noteSchema } from "@/collab/schema";
import { collabUndoManager } from "@/collab/undo";
import { P, mountEditor } from "@/test/columns-fixtures";
import { cellImageCss, cellImageDom, cellImagePositions, cellImageUrl, selectCellImage, tableWithImages } from "@/test/cell-image-fixtures";
import { uploadInlineWaits, writeUploadedInline } from "./yjs-inline-write";

const seedEditor = BlockNoteEditor.create({ schema: noteSchema });
const U = cellImageUrl(7);
const image = (over: Partial<UploadResponseDto> = {}): UploadResponseDto => ({ id: "u7", url: U, mime: "image/png", kind: "image", ...over });

function docWith(blocks: unknown[]): Y.Doc {
  const doc = new Y.Doc();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote PartialBlock generic triple, repo convention
  blocksToYXmlFragment(seedEditor, blocks as any, doc.getXmlFragment(YDOC_FRAGMENT));
  return doc;
}

function inlineImages(doc: Y.Doc): Y.XmlElement[] {
  const out: Y.XmlElement[] = [];
  const walk = (node: Y.XmlElement | Y.XmlFragment) => {
    for (const child of node.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName === INLINE_IMAGE_TYPE) out.push(child);
      else walk(child);
    }
  };
  walk(doc.getXmlFragment(YDOC_FRAGMENT));
  return out;
}

const pending = (uploadKey: string, over: Partial<InlineImageAttrs> = {}): Partial<InlineImageAttrs> => ({ url: "", uploadKey, ...over });
const attrsOf = (el: Y.XmlElement) => {
  const a = el.getAttributes() as Record<string, unknown>;
  return { url: a.url ?? "", name: a.name ?? "", uploadKey: a.uploadKey ?? "", width: Number(a.width ?? 160) };
};

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

describe("writeUploadedInline", () => {
  it("YW1 one matching placeholder: url and name set, upload key cleared", () => {
    const doc = docWith([P("x"), tableWithImages([[["a", pending("k1")], "b"]], "t1")]);
    expect(uploadInlineWaits(doc, "k1")).toBe(true);
    expect(writeUploadedInline(doc, "k1", image(), "shot.png")).toBe("written");
    expect(inlineImages(doc).map(attrsOf)).toEqual([{ url: U, name: "shot.png", uploadKey: "", width: 160 }]);
    expect(uploadInlineWaits(doc, "k1")).toBe(false);
  });

  it("YW2 no placeholder with that key: missing, nothing changes", () => {
    const doc = docWith([P("x"), tableWithImages([[[pending("other")], "b"]], "t1")]);
    const before = Y.encodeStateAsUpdate(doc);
    expect(uploadInlineWaits(doc, "k1")).toBe(false);
    expect(writeUploadedInline(doc, "k1", image(), "shot.png")).toBe("missing");
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
  });

  it("YW3 the server says the file is not an image: not_image, the document is unchanged", () => {
    const doc = docWith([P("x"), tableWithImages([[[pending("k1")], "b"]], "t1")]);
    const before = Y.encodeStateAsUpdate(doc);
    expect(writeUploadedInline(doc, "k1", image({ kind: "file", mime: "application/pdf" }), "a.pdf")).toBe("not_image");
    expect(Y.encodeStateAsUpdate(doc)).toEqual(before);
    expect(inlineImages(doc).map(attrsOf)).toEqual([{ url: "", name: "", uploadKey: "k1", width: 160 }]);
  });

  it("YW4 two placeholders with the same key (left by undo and redo): both get the file", () => {
    const doc = docWith([P("x"), tableWithImages([[[pending("k1")], [pending("k1")]], [[pending("k2")], "d"]], "t1")]);
    expect(writeUploadedInline(doc, "k1", image(), "shot.png")).toBe("written");
    expect(inlineImages(doc).map(attrsOf)).toEqual([
      { url: U, name: "shot.png", uploadKey: "", width: 160 },
      { url: U, name: "shot.png", uploadKey: "", width: 160 },
      { url: "", name: "", uploadKey: "k2", width: 160 },
    ]);
  });

  it.each([
    ["an image narrower than 160 sets the width to it", 160, 80, 80],
    ["a tiny image is clamped to 32", 160, 20, 32],
    ["a width changed meanwhile is kept", 200, 80, 200],
    ["an unknown natural width keeps 160", 160, undefined, 160],
    ["an image wider than 160 keeps 160", 160, 900, 160],
  ])("YW5 %s", (_label, width, naturalWidth, expected) => {
    const doc = docWith([P("x"), tableWithImages([[[pending("k1", { width })], "b"]], "t1")]);
    expect(writeUploadedInline(doc, "k1", image(), "shot.png", naturalWidth)).toBe("written");
    expect(attrsOf(inlineImages(doc)[0]!).width).toBe(expected);
  });

  it("YW5 a width stored as the string \"160\" counts as the created width", () => {
    const doc = docWith([P("x"), tableWithImages([[[pending("k1")], "b"]], "t1")]);
    inlineImages(doc)[0]!.setAttribute("width", "160");
    writeUploadedInline(doc, "k1", image(), "shot.png", 64);
    expect(attrsOf(inlineImages(doc)[0]!).width).toBe(64);
  });

  it("YW7 a node with the same key that already has a url is not overwritten", () => {
    const doc = docWith([P("x"), tableWithImages([[[pending("k1", { url: cellImageUrl(1), name: "kept.png" })], [pending("k1")]]], "t1")]);
    expect(writeUploadedInline(doc, "k1", image(), "shot.png")).toBe("written");
    const [first, second] = inlineImages(doc).map(attrsOf);
    expect(first).toEqual({ url: cellImageUrl(1), name: "kept.png", uploadKey: "k1", width: 160 });
    expect(second).toEqual({ url: U, name: "shot.png", uploadKey: "", width: 160 });
  });

  it("YW6 with the note open on the same doc, the editor's node view is updated in place and gets a visible resize handle", () => {
    const style = document.createElement("style");
    style.textContent = cellImageCss();
    document.head.appendChild(style);
    cleanups.push(() => style.remove());
    const mounted = mountEditor([P("x"), tableWithImages([[["a", pending("k1")], "b"]], "t1")], { collab: true });
    cleanups.push(() => mounted.destroy());
    const editor = mounted.editor;
    const doc = collabUndoManager(editor)!.doc;
    const pos = cellImagePositions(editor)[0]!;
    selectCellImage(editor, pos);
    const span = cellImageDom(editor, pos);
    const handle = span.querySelector<HTMLElement>('[data-kb-cell-image-part="handle"]')!;
    expect(span.hasAttribute("data-kb-pending")).toBe(true);
    expect(getComputedStyle(handle).display).toBe("none");

    expect(writeUploadedInline(doc, "k1", image(), "shot.png", 120)).toBe("written");

    expect(cellImageDom(editor, cellImagePositions(editor)[0]!)).toBe(span);
    expect(span.hasAttribute("data-kb-pending")).toBe(false);
    expect(span.querySelector("img")).not.toBeNull();
    expect(span.style.width).toBe("120px");
    expect(editor.prosemirrorState.doc.nodeAt(pos)!.attrs).toMatchObject({ url: U, name: "shot.png", uploadKey: "", width: 120 });
    expect(span.querySelector('[data-kb-cell-image-part="handle"]')).toBe(handle);
    expect(getComputedStyle(handle).display).toBe("block");
  });
});
