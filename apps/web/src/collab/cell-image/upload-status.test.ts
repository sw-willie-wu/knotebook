/* eslint-disable @typescript-eslint/no-explicit-any -- tests reach into PM's view and input state directly (types unavailable in apps/web) */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYXmlFragment, withCollaboration } from "@blocknote/core/yjs";
import { YDOC_FRAGMENT, type InlineImageAttrs } from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import i18n from "@/i18n";
import { noteSchema } from "@/collab/schema";
import { bindUploadNote } from "@/collab/upload-block-status";
import { P, textPos, type AnyEditor } from "@/test/columns-fixtures";
import { cellImageCss, cellImageDom, cellImagePositions, cellImageUrl, selectCellImage, tableWithImages, type CellImageCell } from "@/test/cell-image-fixtures";
import { getUploadItems, patchUpload, putUpload, removeUpload, resetUploadQueueForTest, type UploadItem } from "@/uploads/upload-queue-store";
import { writeUploadedInline } from "@/uploads/yjs-inline-write";
import { insertInlineImages } from "./insert";

const runner = vi.hoisted(() => ({ retryUpload: vi.fn(() => Promise.resolve()) }));
vi.mock("@/uploads/upload-runner", () => runner);

// Counts live queue subscriptions: the status part must hold its own until the node view is destroyed.
const subs = vi.hoisted(() => ({ live: 0 }));
vi.mock("@/uploads/upload-queue-store", async (importOriginal) => {
  const store = await importOriginal<typeof import("@/uploads/upload-queue-store")>();
  return {
    ...store,
    subscribeUploads: (listener: () => void) => {
      subs.live += 1;
      const off = store.subscribeUploads(listener);
      let done = false;
      return () => {
        if (!done) subs.live -= 1;
        done = true;
        return off();
      };
    },
  };
});

const MB = 1024 * 1024;
const U = cellImageUrl(3);
const cleanups: (() => void)[] = [];

beforeEach(async () => {
  await i18n.changeLanguage("en");
  resetUploadQueueForTest();
  runner.retryUpload.mockClear();
  document.querySelector("[data-upload-announcer]")?.replaceChildren();
});

afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
  resetUploadQueueForTest();
  vi.useRealTimers();
  vi.restoreAllMocks();
});

const pending = (uploadKey: string, over: Partial<InlineImageAttrs> = {}): Partial<InlineImageAttrs> => ({ url: "", uploadKey, ...over });

/** A collab editor on its own doc, bound to `noteId` before mounting (as NoteEditor binds it in the render that creates the editor). */
function mount(rows: ReadonlyArray<ReadonlyArray<CellImageCell>>, { noteId = "note-1" as string | null } = {}) {
  const doc = new Y.Doc();
  const fragment = doc.getXmlFragment(YDOC_FRAGMENT);
  const seed = BlockNoteEditor.create({ schema: noteSchema, initialContent: [P("x"), tableWithImages(rows, "t1")] as never }) as AnyEditor;
  blocksToYXmlFragment(seed, seed.document, fragment);
  const editor = BlockNoteEditor.create(
    withCollaboration({
      schema: noteSchema,
      collaboration: { provider: { awareness: undefined }, fragment, user: { id: "u1", name: "User 1", color: "hsl(0 65% 45%)" } },
    } as any),
  ) as any as AnyEditor;
  if (noteId !== null) bindUploadNote(editor, noteId);
  const el = document.createElement("div");
  document.body.appendChild(el);
  editor.mount(el);
  let alive = true;
  const unmount = () => {
    if (!alive) return;
    alive = false;
    editor.unmount();
    el.remove();
  };
  cleanups.push(() => {
    unmount();
    doc.destroy();
  });
  return { editor, doc, view: editor.prosemirrorView as any, unmount };
}

function item(over: Partial<UploadItem> = {}): UploadItem {
  return {
    id: "upload-1",
    noteId: "note-1",
    blockId: "t1",
    inlineKey: "k1",
    fileName: "shot.png",
    size: 4 * MB,
    loaded: MB,
    expectedUrl: "",
    status: "uploading",
    ...over,
  };
}

const wrapperAt = (editor: AnyEditor, n = 0) => cellImageDom(editor, cellImagePositions(editor)[n]!);
const statusAt = (editor: AnyEditor, n = 0) => wrapperAt(editor, n).querySelector<HTMLElement>('[data-kb-cell-image-part="status"]')!;
const region = () => document.querySelector<HTMLElement>('[role="status"][data-upload-announcer]');
const interrupted = () => new ApiFail(0, "upload_interrupted", "x");
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

function injectCss() {
  const style = document.createElement("style");
  style.textContent = cellImageCss();
  document.head.appendChild(style);
  cleanups.push(() => style.remove());
}

describe("cell image placeholder: upload state", () => {
  it("US1 uploading: the file name, the percent and a progress bar inside the placeholder's frame", () => {
    const { editor } = mount([[[pending("k1")], "b"]]);
    putUpload(item());
    const status = statusAt(editor);
    expect(status.style.display).toBe("");
    expect(status.dataset.uploadState).toBe("uploading");
    expect(status.closest(".kb-cell-image-status")).not.toBeNull();
    expect(status.textContent).toContain("shot.png");
    expect(status.textContent).toContain("25% · 1 MB / 4 MB");
    expect(status.querySelector('[role="progressbar"]')!.getAttribute("aria-valuenow")).toBe("25");
  });

  it("US2 a failure with Retry: pressing Retry leaves the editor's selection alone, and clicking it retries that item", async () => {
    const { editor, view } = mount([[[pending("k1")], "b"]]);
    putUpload(item({ status: "failed", error: interrupted() }));
    const button = statusAt(editor).querySelector("button")!;
    expect(button.textContent).toBe("Retry");
    view.posAtCoords = () => ({ pos: cellImagePositions(editor)[0]!, inside: cellImagePositions(editor)[0]! });
    const caret = textPos(editor, "b", 1);
    view.dispatch(view.state.tr.setSelection(view.state.selection.constructor.near(view.state.doc.resolve(caret))));
    const before = JSON.stringify(view.state.selection.toJSON());

    const down = new Event("mousedown", { bubbles: true, cancelable: true });
    for (const [k, v] of Object.entries({ button: 0, clientX: 5, clientY: 5 })) Object.defineProperty(down, k, { value: v });
    button.dispatchEvent(down);

    expect(down.defaultPrevented).toBe(true);
    expect(view.input.mouseDown).toBeNull();
    expect(JSON.stringify(view.state.selection.toJSON())).toBe(before);
    button.click();
    await vi.waitFor(() => expect(runner.retryUpload).toHaveBeenCalledWith("upload-1"));
  });

  it("US3 no queue item for the key: the frame with an image icon and Image not uploaded", () => {
    const { editor } = mount([[[pending("k1")], "b"]]);
    putUpload(item({ inlineKey: "other" }));
    const status = statusAt(editor);
    expect(status.style.display).toBe("");
    expect(status.textContent).toBe("Image not uploaded");
    expect(status.querySelector("svg")).not.toBeNull();
    expect(status.querySelector('[role="progressbar"]')).toBeNull();
    expect(status.dataset.uploadState).toBeUndefined();
  });

  it("US3 an item of another note with the same key, or an editor bound to no note, shows Image not uploaded", () => {
    const other = mount([[[pending("k1")], "b"]], { noteId: "note-2" });
    const unbound = mount([[[pending("k1")], "b"]], { noteId: null });
    putUpload(item());
    expect(statusAt(other.editor).textContent).toBe("Image not uploaded");
    expect(statusAt(unbound.editor).textContent).toBe("Image not uploaded");
  });

  it("US4 read-only: the placeholder is not shown (the real CSS)", () => {
    injectCss();
    const { editor } = mount([[[pending("k1")], "b"]]);
    putUpload(item());
    const wrapper = wrapperAt(editor);
    expect(getComputedStyle(wrapper).display).not.toBe("none");
    editor.isEditable = false;
    expect(getComputedStyle(wrapper).display).toBe("none");
    editor.isEditable = true;
    expect(getComputedStyle(wrapper).display).not.toBe("none");
  });

  it("US5 two cells of one table uploading at once are announced separately: each start once, and the first one's landing", () => {
    const { editor, doc } = mount([[[pending("k1")], [pending("k2")]]]);
    const said: string[] = [];
    const hear = () => {
      const text = region()?.textContent ?? "";
      if (text !== "") said.push(text);
      if (region()) region()!.textContent = "";
    };
    putUpload(item());
    hear();
    putUpload(item({ id: "upload-2", inlineKey: "k2", fileName: "other.png" }));
    hear();
    patchUpload("upload-1", { status: "writing", loaded: 4 * MB });
    hear();
    patchUpload("upload-2", { loaded: 2 * MB });
    hear();
    writeUploadedInline(doc, "k1", { id: "u3", url: U, mime: "image/png", kind: "image" }, "shot.png");
    removeUpload("upload-1");
    hear();
    expect(said).toEqual(["Uploading shot.png", "Uploading other.png", "shot.png: Saving to the note…", "shot.png uploaded"]);
    expect(statusAt(editor, 1).dataset.uploadState).toBe("uploading");
  });

  it("US8 the upload landing: announced with the file name, the state hidden, the subscription kept until the node view goes", async () => {
    const { editor, doc, unmount } = mount([[[pending("k1")], "b"]]);
    const live = subs.live;
    putUpload(item({ status: "writing" }));
    const wrapper = wrapperAt(editor);
    const status = statusAt(editor);
    region()!.textContent = "";

    expect(writeUploadedInline(doc, "k1", { id: "u3", url: U, mime: "image/png", kind: "image" }, "shot.png")).toBe("written");
    expect(wrapperAt(editor)).toBe(wrapper);
    expect(status.style.display).toBe("none");
    expect(status.childElementCount).toBe(0);
    expect(status.parentElement).toBe(wrapper);
    expect(subs.live).toBe(live);

    removeUpload("upload-1");
    expect(region()!.textContent).toBe("shot.png uploaded");
    expect(subs.live).toBe(live);
    expect(statusAt(editor)).toBe(status);

    unmount();
    await settle();
    expect(subs.live).toBe(live - 1);
  });

  it("US8 an item that leaves without its url being written (dismissed) is not announced as uploaded", () => {
    const { editor } = mount([[[pending("k1")], "b"]]);
    putUpload(item({ status: "failed", error: interrupted() }));
    region()!.textContent = "";
    removeUpload("upload-1");
    expect(region()!.textContent).toBe("");
    expect(statusAt(editor).textContent).toBe("Image not uploaded");
  });

  it("US9 the placeholder coming back (redo) after its upload ended up no longer placed: Image not uploaded, no progress, no Retry", () => {
    const { editor } = mount([["a", "b"]]);
    putUpload(item({ status: "unplaced", stored: true }));
    expect(insertInlineImages(editor, textPos(editor, "a", 1), [pending("k1")])).toBe(true);
    const status = statusAt(editor);
    expect(status.textContent).toBe("Image not uploaded");
    expect(status.querySelector('[role="progressbar"]')).toBeNull();
    expect(status.querySelector("button")).toBeNull();
  });

  it("US10 a file the server says is not an image: the reason in place, without Retry", () => {
    const { editor } = mount([[[pending("k1")], "b"]]);
    putUpload(item({ status: "failed", stored: true, error: new ApiFail(0, "upload_not_image", "Not an image") }));
    const status = statusAt(editor);
    expect(status.querySelector(".text-destructive")!.textContent).toBe("This file isn't an image, so it can't go in a table cell.");
    expect(status.querySelector("button")).toBeNull();
  });

  it("US12 a placeholder rendering in a bound editor puts the announcement region in the page before there is anything to say", () => {
    document.querySelector("[data-upload-announcer]")?.remove();
    mount([[[pending("k1")], "b"]]);
    expect(region()).not.toBeNull();
    expect(region()!.textContent).toBe("");
  });

  it("US11 an image with a url has no state shown, even with its key still set and an item for that key queued", () => {
    const { editor } = mount([[[{ url: U, uploadKey: "k1" }], "b"]]);
    putUpload(item());
    expect(statusAt(editor).style.display).toBe("none");
    expect(statusAt(editor).childElementCount).toBe(0);
  });
});

describe("cell image placeholder: removed", () => {
  it.each([
    ["not on the server yet: the item leaves the queue", {}, []],
    ["already stored: the item is listed as no longer placed", { stored: true }, ["unplaced"]],
  ])("US6 a failed upload's placeholder deleted, %s", async (_label, over, expected) => {
    const { editor, view } = mount([[[pending("k1")], "b"]]);
    putUpload(item({ status: "failed", error: interrupted(), ...over }));
    putUpload(item({ id: "upload-2", inlineKey: "k2", status: "failed", error: interrupted() }));
    const pos = cellImagePositions(editor)[0]!;
    view.dispatch(view.state.tr.delete(pos, pos + 1));
    await settle();
    expect(getUploadItems().filter((i) => i.inlineKey === "k1").map((i) => i.status)).toEqual(expected);
    expect(getUploadItems().filter((i) => i.inlineKey === "k2")).toHaveLength(1);
  });

  it("US6 deleting the placeholder leaves another note's failed item with the same key alone", async () => {
    const { editor, view } = mount([[[pending("k1")], "b"]]);
    putUpload(item({ status: "failed", error: interrupted() }));
    putUpload(item({ id: "upload-2", noteId: "note-2", status: "failed", error: interrupted() }));
    const pos = cellImagePositions(editor)[0]!;
    view.dispatch(view.state.tr.delete(pos, pos + 1));
    await settle();
    expect(getUploadItems().map((i) => i.id)).toEqual(["upload-2"]);
  });

  it("US6 a running upload whose placeholder is deleted is left to the runner", async () => {
    const { editor, view } = mount([[[pending("k1")], "b"]]);
    putUpload(item());
    const pos = cellImagePositions(editor)[0]!;
    view.dispatch(view.state.tr.delete(pos, pos + 1));
    await settle();
    expect(getUploadItems()).toEqual([expect.objectContaining({ status: "uploading" })]);
  });

  it("US6 leaving the note keeps a failed item: the placeholder is still in the document", async () => {
    const { unmount } = mount([[[pending("k1")], "b"]]);
    putUpload(item({ status: "failed", error: interrupted() }));
    unmount();
    await settle();
    expect(getUploadItems()).toHaveLength(1);
  });

  it("US6 the editor unmounted before the check runs: nothing thrown", async () => {
    const errors: unknown[] = [];
    const onError = (event: ErrorEvent) => errors.push(event.error);
    window.addEventListener("error", onError);
    cleanups.push(() => window.removeEventListener("error", onError));
    const { editor, view, unmount } = mount([[[pending("k1")], "b"]]);
    putUpload(item({ status: "failed", error: interrupted() }));
    const pos = cellImagePositions(editor)[0]!;
    view.dispatch(view.state.tr.delete(pos, pos + 1));
    unmount();
    await settle();
    expect(errors).toEqual([]);
  });

  it("US6 moving the placeholder (deleted and inserted in one step) keeps the failed item", async () => {
    const { editor, view } = mount([[[pending("k1")], "b"]]);
    putUpload(item({ status: "failed", error: interrupted() }));
    const pos = cellImagePositions(editor)[0]!;
    const node = view.state.doc.nodeAt(pos);
    const target = textPos(editor, "b", 1);
    view.dispatch(view.state.tr.insert(target, node).delete(pos, pos + 1));
    await settle();
    expect(getUploadItems()).toHaveLength(1);
  });
});

describe("cell image placeholder: dragging", () => {
  it("US7 a selected failed placeholder: nothing from its state up to the editor is draggable, and nothing in the editor is", () => {
    const { editor, view } = mount([[[pending("k1")], "b"]]);
    putUpload(item({ status: "failed", error: interrupted() }));
    selectCellImage(editor, cellImagePositions(editor)[0]!);
    expect(wrapperAt(editor).classList.contains("ProseMirror-selectednode")).toBe(true);
    const button = statusAt(editor).querySelector("button")!;
    for (let node: HTMLElement | null = button; node && node !== view.dom; node = node.parentElement) {
      expect(node.getAttribute("draggable"), node.className).not.toBe("true");
    }
    expect(editor.domElement!.querySelector('[draggable="true"]')).toBeNull();
  });
});
