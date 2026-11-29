/* eslint-disable @typescript-eslint/no-explicit-any -- tests reach into PM's view directly (types unavailable in apps/web) */
import { afterEach, describe, expect, it } from "vitest";
import { P, mountEditor, type AnyEditor, type PartialBlockLike } from "@/test/columns-fixtures";
import { cellImageCss, cellImageDom, cellImagePositions, cellImageUrl } from "@/test/cell-image-fixtures";

// The real index.css rules, matched by jsdom (no layout): a cell image that may shrink to its cell has max-width 100%, others none.

const cleanups: (() => void)[] = [];
afterEach(() => {
  while (cleanups.length) cleanups.pop()!();
});

const text = (t: string) => ({ type: "tableCell", content: [{ type: "text", text: t, styles: {} }] });

function table(columnWidths: (number | undefined)[], opts: { colspan?: number; image?: Record<string, unknown>; rows?: 1 | 2 } = {}): PartialBlockLike {
  const span = opts.colspan ?? 1;
  const image = { type: "inlineImage", props: { url: cellImageUrl(1), ...opts.image } };
  return {
    type: "table",
    content: {
      type: "tableContent",
      columnWidths,
      rows: [
        { cells: [{ type: "tableCell", content: [image], ...(span > 1 ? { props: { colspan: span } } : {}) }, ...columnWidths.slice(span).map(() => text("r"))] },
        ...(opts.rows === 1 ? [] : [{ cells: columnWidths.map(() => text("x")) }]),
      ],
    },
  } as PartialBlockLike;
}

function setup(block: PartialBlockLike) {
  const style = document.createElement("style");
  style.textContent = cellImageCss();
  document.head.appendChild(style);
  const mounted = mountEditor([P("x"), block]);
  cleanups.push(() => {
    mounted.destroy();
    style.remove();
  });
  return mounted.editor;
}

const firstImage = (editor: AnyEditor) => cellImageDom(editor, cellImagePositions(editor)[0]!);
const shrinks = (editor: AnyEditor) => {
  const wrapper = firstImage(editor);
  const img = wrapper.querySelector("img");
  return { wrapper: getComputedStyle(wrapper).maxWidth, img: img ? getComputedStyle(img).maxWidth : null, colwidth: wrapper.closest("td")!.getAttribute("colwidth") };
};

describe("cell images in sized columns (CSS)", () => {
  it("SC1 only a cell with a width for every column it spans lets its image shrink", () => {
    expect(shrinks(setup(table([200, 150])))).toEqual({ wrapper: "100%", img: "100%", colwidth: "200" });
    expect(shrinks(setup(table([undefined, 150])))).toEqual({ wrapper: "none", img: "none", colwidth: null });
    expect(shrinks(setup(table([undefined, undefined, 90], { colspan: 2 })))).toEqual({ wrapper: "none", img: "none", colwidth: "," });
    expect(shrinks(setup(table([120, undefined, 90], { colspan: 2 })))).toEqual({ wrapper: "none", img: "none", colwidth: "120," });
    expect(shrinks(setup(table([undefined, 100, 90], { colspan: 2 })))).toEqual({ wrapper: "none", img: "none", colwidth: ",100" });
    expect(shrinks(setup(table([120, 100, 90], { colspan: 2 })))).toEqual({ wrapper: "100%", img: "100%", colwidth: "120,100" });
  });

  it("SC2 zero and NaN segments count as no width; the node view is kept while its cell's width changes; a placeholder keeps its own width", () => {
    expect(shrinks(setup(table([120, 0, 90], { colspan: 2 })))).toEqual({ wrapper: "none", img: "none", colwidth: "120,0" });
    expect(shrinks(setup(table([0, 120, 90], { colspan: 2 })))).toEqual({ wrapper: "none", img: "none", colwidth: "0,120" });
    expect(shrinks(setup(table([120, 0, 90, 80], { colspan: 3 })))).toEqual({ wrapper: "none", img: "none", colwidth: "120,0,90" });
    expect(shrinks(setup(table([120, undefined, 90, 80], { colspan: 3 })))).toEqual({ wrapper: "none", img: "none", colwidth: "120,,90" });
    expect(shrinks(setup(table([Number.NaN, Number.NaN, 90], { colspan: 2 })))).toEqual({ wrapper: "none", img: "none", colwidth: "NaN,NaN" });

    // One row: with two, pm-tables' fixTables would put the other cell's width back into a changed cell.
    const editor = setup(table([200, 150], { rows: 1 }));
    const view = editor.prosemirrorView as any;
    const pos = cellImagePositions(editor)[0]!;
    const $pos = view.state.doc.resolve(pos);
    const cellPos = $pos.before($pos.depth - 1);
    const wrapper = firstImage(editor);
    for (const [colwidth, attr, max] of [
      [[0], "0", "none"],
      [[Number.NaN], "NaN", "none"],
      [[80], "80", "100%"],
    ] as const) {
      view.dispatch(view.state.tr.setNodeAttribute(cellPos, "colwidth", [...colwidth]));
      expect(firstImage(editor)).toBe(wrapper);
      expect(shrinks(editor), attr).toEqual({ wrapper: max, img: max, colwidth: attr });
    }

    const pending = setup(table([200, 150], { image: { url: "", uploadKey: "k" } }));
    expect(getComputedStyle(firstImage(pending)).maxWidth).toBe("none");
  });
});
