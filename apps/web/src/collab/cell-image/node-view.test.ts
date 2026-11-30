/* eslint-disable @typescript-eslint/no-explicit-any -- tests reach into PM's view and input state directly (types unavailable in apps/web) */
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { Awareness } from "y-protocols/awareness";
import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYXmlFragment } from "@blocknote/core/yjs";
import { CELL_IMAGE_PENDING_ATTR, YDOC_FRAGMENT } from "@knotebook/shared";
import { buildReadonlyNoteEditorOptions } from "@/collab/editor-options";
import { noteSchema } from "@/collab/schema";
import { publicMediaUrl } from "@/lib/public-media-url";
import type { PublicNoteRef } from "@/lib/public-note-ref";
import { P, mountEditor, type AnyEditor, type PartialBlockLike } from "@/test/columns-fixtures";
import { cellImageCss, cellImageDom, cellImagePositions, cellImageUrl, selectCellImage, tableWithImages } from "@/test/cell-image-fixtures";
import { registerCellImagePart, type CellImageView } from "./node-view";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const U = cellImageUrl(1);
const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

function setup(blocks: PartialBlockLike[]) {
  const mounted = mountEditor(blocks);
  cleanups.push(() => mounted.destroy());
  const editor = mounted.editor;
  const pos = cellImagePositions(editor)[0]!;
  return { editor, view: editor.prosemirrorView! as any, pos, dom: () => cellImageDom(editor, pos) };
}

const oneImage = (props: Record<string, unknown>) => [tableWithImages([[["a", props, "b"]]])];

function caretAt(editor: AnyEditor, pos: number): void {
  const view = editor.prosemirrorView! as any;
  let base = view.state.selection.constructor;
  for (let p = Object.getPrototypeOf(base); p && p !== Function.prototype; p = Object.getPrototypeOf(base)) base = p;
  view.dispatch(view.state.tr.setSelection(base.fromJSON(view.state.doc, { type: "text", anchor: pos, head: pos })));
}

function mouse(type: string, target: EventTarget, x = 5, y = 5): void {
  const event = new Event(type, { bubbles: true, cancelable: true });
  Object.defineProperty(event, "button", { value: 0 });
  Object.defineProperty(event, "clientX", { value: x });
  Object.defineProperty(event, "clientY", { value: y });
  target.dispatchEvent(event);
}

describe("cell image node view", () => {
  it("NV1 an image in a table cell renders as span.kb-cell-image > img with its width, the img not draggable and the wrapper without a draggable attribute", () => {
    const { dom } = setup(oneImage({ url: U, width: 200 }));
    const wrapper = dom();
    expect(wrapper.closest("td")).not.toBeNull();
    expect(wrapper.classList.contains("kb-cell-image")).toBe(true);
    expect(wrapper.getAttribute("contenteditable")).toBe("false");
    expect(wrapper.getAttribute("data-inline-content-type")).toBe("inlineImage");
    const img = wrapper.querySelector(":scope > img") as HTMLImageElement;
    expect(img).not.toBeNull();
    expect(img.style.width).toBe("200px");
    expect(wrapper.style.width).toBe("200px");
    expect(img.draggable).toBe(false);
    expect(wrapper.hasAttribute("draggable")).toBe(false);
    expect(wrapper.hasAttribute(CELL_IMAGE_PENDING_ATTR)).toBe(false);
  });

  it("NV2 selecting the image adds ProseMirror-selectednode and makes only the img draggable; deselecting makes it not draggable again", () => {
    const { editor, pos, dom } = setup(oneImage({ url: U, width: 200 }));
    selectCellImage(editor, pos);
    const wrapper = dom();
    const img = wrapper.querySelector("img")!;
    expect(wrapper.classList.contains("ProseMirror-selectednode")).toBe(true);
    expect(img.draggable).toBe(true);
    expect(wrapper.hasAttribute("draggable")).toBe(false);
    caretAt(editor, pos);
    expect(wrapper.classList.contains("ProseMirror-selectednode")).toBe(false);
    expect(img.draggable).toBe(false);
    expect(wrapper.hasAttribute("draggable")).toBe(false);
  });

  it("NV3 a placeholder (empty url) has no img and is marked pending; selected, nothing in the editor is draggable, and a dragstart on it is cancelled", () => {
    const { editor, pos, dom } = setup(oneImage({ url: "", uploadKey: "k" }));
    const wrapper = dom();
    expect(wrapper.hasAttribute(CELL_IMAGE_PENDING_ATTR)).toBe(true);
    expect(wrapper.querySelector("img")).toBeNull();
    expect(wrapper.querySelector(".kb-cell-image-status")).not.toBeNull();
    expect(wrapper.style.width).toBe("160px");
    selectCellImage(editor, pos);
    expect(wrapper.classList.contains("ProseMirror-selectednode")).toBe(true);
    expect(editor.domElement!.querySelectorAll('[draggable="true"]')).toHaveLength(0);
    const event = new Event("dragstart", { bubbles: true, cancelable: true });
    wrapper.dispatchEvent(event);
    expect(event.defaultPrevented).toBe(true);
  });

  describe("update() in place", () => {
    const parts: Array<() => void> = [];
    afterEach(() => {
      while (parts.length) parts.pop()!();
    });

    it("NV4 width and url changes are applied in place: same wrapper, new sizes, the placeholder turns into an image, and registered parts are updated, not destroyed", () => {
      const update = vi.fn();
      const destroy = vi.fn();
      const created: HTMLElement[] = [];
      parts.push(
        registerCellImagePart((v: CellImageView) => {
          const el = document.createElement("span");
          el.setAttribute("data-kb-cell-image-part", "spy");
          v.dom.appendChild(el);
          created.push(el);
          return { update, destroy };
        }),
      );
      const { editor, pos, dom } = setup(oneImage({ url: "", uploadKey: "k" }));
      const wrapper = dom();
      expect(created).toHaveLength(1);
      const partEl = created[0]!;

      editor.transact((tr) => tr.setNodeAttribute(pos, "width", 300));
      expect(dom()).toBe(wrapper);
      expect(wrapper.style.width).toBe("300px");

      editor.transact((tr) => tr.setNodeAttribute(pos, "url", U).setNodeAttribute(pos, "uploadKey", ""));
      expect(dom()).toBe(wrapper);
      const img = wrapper.querySelector("img")!;
      expect(img).not.toBeNull();
      expect(img.style.width).toBe("300px");
      expect(wrapper.hasAttribute(CELL_IMAGE_PENDING_ATTR)).toBe(false);
      expect(wrapper.querySelector(".kb-cell-image-status")).toBeNull();

      editor.transact((tr) => tr.setNodeAttribute(pos, "width", 240));
      expect(dom()).toBe(wrapper);
      expect(wrapper.style.width).toBe("240px");
      expect(img.style.width).toBe("240px");

      expect(created).toHaveLength(1);
      expect(destroy).not.toHaveBeenCalled();
      expect(partEl.parentElement).toBe(wrapper);
      const seen = update.mock.calls.map(([n]) => ({ url: n.attrs.url, uploadKey: n.attrs.uploadKey, width: n.attrs.width }));
      expect(seen).toContainEqual({ url: U, uploadKey: "", width: 300 });
      expect(seen.at(-1)).toEqual({ url: U, uploadKey: "", width: 240 });
    });

    it("NV9 an image whose url is cleared turns back into a placeholder in place", () => {
      const { editor, pos, dom } = setup(oneImage({ url: U, width: 200 }));
      const wrapper = dom();
      editor.transact((tr) => tr.setNodeAttribute(pos, "url", ""));
      expect(dom()).toBe(wrapper);
      expect(wrapper.querySelector("img")).toBeNull();
      expect(wrapper.hasAttribute(CELL_IMAGE_PENDING_ATTR)).toBe(true);
    });
  });

  it("NV11 a placeholder that becomes an image while selected gets a draggable img; while not selected the img is not draggable", () => {
    const selected = setup(oneImage({ url: "", uploadKey: "k" }));
    selectCellImage(selected.editor, selected.pos);
    selected.editor.transact((tr) => tr.setNodeAttribute(selected.pos, "url", U));
    const wrapper = selected.dom();
    expect(wrapper.classList.contains("ProseMirror-selectednode")).toBe(true);
    expect(wrapper.querySelector("img")!.draggable).toBe(true);
    expect(wrapper.hasAttribute("draggable")).toBe(false);

    const unselected = setup(oneImage({ url: "", uploadKey: "k" }));
    unselected.editor.transact((tr) => tr.setNodeAttribute(unselected.pos, "url", U));
    expect(unselected.dom().classList.contains("ProseMirror-selectednode")).toBe(false);
    expect(unselected.dom().querySelector("img")!.draggable).toBe(false);
  });

  it("NV5 a mousedown inside a node view part is not handled by ProseMirror (no pending drag), while one on the selected img is", () => {
    const remove = registerCellImagePart((v) => {
      const el = document.createElement("span");
      el.setAttribute("data-kb-cell-image-part", "probe");
      v.dom.appendChild(el);
      return null;
    });
    cleanups.push(remove);
    const { editor, view, pos, dom } = setup(oneImage({ url: U, width: 200 }));
    view.posAtCoords = () => ({ pos, inside: pos });
    selectCellImage(editor, pos);
    const wrapper = dom();
    const probe = wrapper.querySelector('[data-kb-cell-image-part="probe"]')!;

    expect(() => mouse("mousedown", probe)).not.toThrow();
    expect(view.input.mouseDown).toBeNull();
    expect(wrapper.hasAttribute("draggable")).toBe(false);
    expect(() => mouse("mouseup", document)).not.toThrow();

    expect(() => mouse("mousedown", wrapper.querySelector("img")!)).not.toThrow();
    expect(view.input.mouseDown).not.toBeNull();
    expect(wrapper.getAttribute("draggable")).toBe("true");
    expect(() => mouse("mouseup", document)).not.toThrow();
    expect(view.input.mouseDown).toBeNull();
  });

  it("NV6 on the public page the img src is the public media URL", async () => {
    const doc = new Y.Doc();
    const seed = BlockNoteEditor.create({ schema: noteSchema, initialContent: [P("x"), ...oneImage({ url: U, width: 200 })] as never });
    blocksToYXmlFragment(seed as any, seed.document, doc.getXmlFragment(YDOC_FRAGMENT));
    const publicRef: PublicNoteRef = { kind: "token", token: "tok123" };
    const editor = BlockNoteEditor.create(
      buildReadonlyNoteEditorOptions({ doc, awareness: new Awareness(doc), publicRef, language: "en" }) as any,
    ) as any as AnyEditor;
    const el = document.createElement("div");
    document.body.appendChild(el);
    editor.mount(el);
    editor.isEditable = false;
    cleanups.push(() => {
      editor.unmount();
      el.remove();
      doc.destroy();
    });
    await flush();
    const img = cellImageDom(editor, cellImagePositions(editor)[0]!).querySelector("img")!;
    expect(img.getAttribute("src")).toBe(publicMediaUrl(publicRef)(U));
    expect(img.getAttribute("src")).toMatch(/^\/api\/public\/notes\/tok123\/uploads\//);
  });

  it("NV10 in the editor without a resolver the img src still goes through the URL guard", async () => {
    const { dom } = setup(oneImage({ url: "javascript:alert(1)", width: 200 }));
    await flush();
    expect(dom().querySelector("img")!.getAttribute("src")).toBe("about:blank");
  });

  it("NV7 with the real index.css rules, a placeholder is hidden while read-only and shown again when editable, without rebuilding the node view", () => {
    const style = document.createElement("style");
    style.textContent = cellImageCss();
    document.head.appendChild(style);
    cleanups.push(() => style.remove());
    const { editor, dom } = setup(oneImage({ url: "", uploadKey: "k" }));
    const wrapper = dom();
    expect(editor.domElement!.classList.contains("bn-editor")).toBe(true);
    expect(getComputedStyle(wrapper).display).not.toBe("none");
    editor.isEditable = false;
    expect(editor.domElement!.getAttribute("contenteditable")).toBe("false");
    expect(dom()).toBe(wrapper);
    expect(getComputedStyle(wrapper).display).toBe("none");
    editor.isEditable = true;
    expect(dom()).toBe(wrapper);
    expect(getComputedStyle(wrapper).display).not.toBe("none");
  });

  it("NV8 an img that fails to load keeps its wrapper, img and width, and can still be selected", () => {
    const { editor, view, pos, dom } = setup(oneImage({ url: U, width: 200 }));
    const wrapper = dom();
    const img = wrapper.querySelector("img")!;
    img.dispatchEvent(new Event("error"));
    expect(dom()).toBe(wrapper);
    expect(img.parentElement).toBe(wrapper);
    expect(img.style.width).toBe("200px");
    expect(wrapper.style.width).toBe("200px");
    selectCellImage(editor, pos);
    expect(view.state.selection.node?.type.name).toBe("inlineImage");
    expect(wrapper.classList.contains("ProseMirror-selectednode")).toBe(true);
  });
});
