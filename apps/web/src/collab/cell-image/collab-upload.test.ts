/* eslint-disable @typescript-eslint/no-explicit-any -- tests reach into PM's view and transactions directly (types unavailable in apps/web) */
import { afterEach, describe, expect, it } from "vitest";
import { INLINE_IMAGE_TYPE, type UploadResponseDto } from "@knotebook/shared";
import { asUndoStep } from "@/collab/columns/undo-step";
import { collabUndoManager } from "@/collab/undo";
import { P, textPos, type AnyEditor } from "@/test/columns-fixtures";
import { cellImageCollabPair, cellImageUrl, tableWithImages } from "@/test/cell-image-fixtures";
import { writeUploadedInline } from "@/uploads/yjs-inline-write";
import { insertInlineImages } from "./insert";

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const U = cellImageUrl(5);
const uploaded: UploadResponseDto = { id: "u5", url: U, mime: "image/png", kind: "image" };

async function pair(rows: Parameters<typeof tableWithImages>[0]) {
  const p = await cellImageCollabPair([P("x"), tableWithImages(rows, "t1")]);
  cleanups.push(() => p.destroy());
  return p;
}

function images(editor: AnyEditor): Array<{ url: string; uploadKey: string; width: number }> {
  const out: Array<{ url: string; uploadKey: string; width: number }> = [];
  editor.prosemirrorState.doc.descendants((node: any) => {
    if (node.type.name === INLINE_IMAGE_TYPE) out.push({ url: node.attrs.url, uploadKey: node.attrs.uploadKey, width: node.attrs.width });
  });
  return out;
}

function cellImagePos(editor: AnyEditor): number {
  let at = -1;
  editor.prosemirrorState.doc.descendants((node: any, pos: number) => {
    if (at === -1 && node.type.name === INLINE_IMAGE_TYPE) at = pos;
  });
  return at;
}

function cellText(editor: AnyEditor): string[] {
  const out: string[] = [];
  editor.prosemirrorState.doc.descendants((node: any) => {
    if (node.type.name === "tableParagraph") out.push(node.textContent);
  });
  return out;
}

describe("cell image uploads with two clients", () => {
  it("CU-CO1 the queue writes the url while the other client types in the same cell: the typing is kept on both", async () => {
    const { a, b, sync } = await pair([[["ab", { url: "", uploadKey: "k1" }], "c"]]);
    const viewB = b.prosemirrorView as any;
    viewB.dispatch(viewB.state.tr.insertText("Z", textPos(b, "ab", 1)));

    expect(writeUploadedInline(collabUndoManager(a)!.doc, "k1", uploaded, "shot.png")).toBe("written");
    await sync();

    for (const editor of [a, b]) {
      expect(cellText(editor)).toEqual(["aZb", "c"]);
      expect(images(editor)).toEqual([{ url: U, uploadKey: "", width: 160 }]);
    }
    expect(JSON.stringify(a.prosemirrorState.doc.toJSON())).toBe(JSON.stringify(b.prosemirrorState.doc.toJSON()));
  });

  it("CU-UNDO undo after the upload landed removes the whole image; redo brings it back with the url, name and width the write set", async () => {
    const { a, b, sync } = await pair([["ab", "c"]]);
    const manager = collabUndoManager(a)!;
    expect(asUndoStep(a, () => insertInlineImages(a, textPos(a, "ab", 1), [{ uploadKey: "k1" }]))).toBe(true);
    await sync();
    expect(writeUploadedInline(manager.doc, "k1", uploaded, "shot.png", 80)).toBe("written");
    await sync();
    const landed = [{ url: U, uploadKey: "", width: 80 }];
    expect(images(b)).toEqual(landed);

    manager.undo();
    await sync();
    expect(images(a)).toEqual([]);
    expect(images(b)).toEqual([]);
    expect(cellText(a)).toEqual(["ab", "c"]);

    manager.redo();
    await sync();
    expect(images(a)).toEqual(landed);
    expect(a.prosemirrorState.doc.nodeAt(cellImagePos(a))!.attrs.name).toBe("shot.png");
    expect(images(b)).toEqual(landed);
    expect(cellText(a)).toEqual(["ab", "c"]);
  });
});
