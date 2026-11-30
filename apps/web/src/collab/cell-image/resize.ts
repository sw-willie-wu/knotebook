import type { BlockNoteEditor } from "@blocknote/core";
import { INLINE_IMAGE_TYPE, SIZE_PX_MAX, SIZE_PX_MIN } from "@knotebook/shared";
import { asUndoStep } from "@/collab/columns/undo-step";
import { cellAt, cellsInColumn, columnWidthOf, type CellSlot } from "./column-cells";
import type { CellImagePart, PMNode } from "./node-view";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote's three generic parameters (repo convention)
type AnyEditor = BlockNoteEditor<any, any, any>;

const clampWidth = (n: number) => Math.min(SIZE_PX_MAX, Math.max(SIZE_PX_MIN, Math.round(n)));

interface Growth {
  col: number;
  from: number;
  to: number;
}

/**
 * The one column that grows so `need` fits the cell: the cell's last column takes the whole shortfall. `null` when it already fits or when any
 * spanned column has no width (automatic layout widens it by itself). Capped at the largest colwidth the markdown writer accepts.
 */
function growthFor(table: PMNode, cell: CellSlot, need: number): Growth | null {
  let total = 0;
  for (let col = cell.colStart; col < cell.colStart + cell.colspan; col++) {
    const width = columnWidthOf(table, col);
    if (width === null) return null;
    total += width;
  }
  if (need <= total) return null;
  const col = cell.colStart + cell.colspan - 1;
  const from = columnWidthOf(table, col)!;
  const to = Math.min(SIZE_PX_MAX, Math.ceil(from + need - total));
  return to > from ? { col, from, to } : null;
}

export function commitCellImageResize(editor: AnyEditor, imagePos: number, width: number, chrome: number): void {
  const w = clampWidth(width);
  asUndoStep(editor, () =>
    editor.transact((tr) => {
      const node = tr.doc.nodeAt(imagePos);
      if (!node || node.type.name !== INLINE_IMAGE_TYPE) return;
      if (node.attrs.width !== w) tr.setNodeAttribute(imagePos, "width", w);
      const hit = cellAt(tr.doc, imagePos);
      const growth = hit && growthFor(hit.table, hit.cell, w + chrome);
      if (!hit || !growth) return;
      // Attribute steps only: rebuilding the table content would rewrite cells another client is typing in.
      for (const slot of cellsInColumn(hit.table, hit.tablePos, growth.col)) {
        const current = slot.node.attrs.colwidth as unknown;
        const next: (number | null)[] = Array.isArray(current) && current.length === slot.colspan ? [...(current as (number | null)[])] : new Array(slot.colspan).fill(null);
        next[growth.col - slot.colStart] = growth.to;
        tr.setNodeAttribute(slot.pos, "colwidth", next);
      }
    }),
  );
}

const px = (value: string) => Number.parseFloat(value) || 0;

function chromeOf(cell: HTMLElement | null): number {
  if (!cell) return 0;
  const style = getComputedStyle(cell);
  return px(style.paddingLeft) + px(style.paddingRight) + px(style.borderLeftWidth) + px(style.borderRightWidth);
}

/** Inline styles TableView writes on the table and its `<col>`s; it ignores mutations there, so a preview can change and restore them. */
interface TablePreview {
  table: HTMLTableElement;
  cols: HTMLElement[];
  colWidths: string[];
  width: string;
  minWidth: string;
}

function tablePreviewOf(cell: HTMLElement | null): TablePreview | null {
  const table = cell?.closest("table");
  if (!table) return null;
  const cols = Array.from(table.querySelectorAll<HTMLElement>(":scope > colgroup > col"));
  return { table, cols, colWidths: cols.map((col) => col.style.width), width: table.style.width, minWidth: table.style.minWidth };
}

function restoreTable(preview: TablePreview): void {
  preview.cols.forEach((col, i) => (col.style.width = preview.colWidths[i]!));
  preview.table.style.width = preview.width;
  preview.table.style.minWidth = preview.minWidth;
}

function previewTable(preview: TablePreview, growth: Growth): void {
  const col = preview.cols[growth.col];
  if (!col) return;
  col.style.width = `${growth.to}px`;
  const delta = growth.to - growth.from;
  if (preview.width) preview.table.style.width = `${px(preview.width) + delta}px`;
  if (preview.minWidth) preview.table.style.minWidth = `${px(preview.minWidth) + delta}px`;
}

export const resizePart: CellImagePart = (view) => {
  const handle = document.createElement("span");
  handle.setAttribute("data-kb-cell-image-part", "handle");
  handle.setAttribute("aria-hidden", "true");
  view.dom.appendChild(handle);

  let stop: ((commit: boolean) => void) | null = null;

  const setWidth = (width: string) => {
    view.dom.style.width = width;
    if (view.img) view.img.style.width = width;
  };

  const onDown = (event: PointerEvent) => {
    if (stop || event.button !== 0) return;
    if (view.node().attrs.url === "" || !view.editor.isEditable) return;
    const pos = view.getPos();
    const doc = view.editor.prosemirrorState.doc;
    if (pos === undefined) return;
    event.preventDefault();
    handle.setPointerCapture(event.pointerId);

    const pointerId = event.pointerId;
    const startX = event.clientX;
    const attrWidth = view.node().attrs.width as number;
    // The drawn width, not the stored one: in a narrow sized column the image is shown smaller, and starting from the stored width would jump.
    const startWidth = Math.round(view.dom.getBoundingClientRect().width) || attrWidth;
    const cellEl = view.dom.closest<HTMLElement>("td, th");
    const chrome = chromeOf(cellEl);
    const hit = cellAt(doc, pos);
    const table = tablePreviewOf(cellEl);
    const styleWidth = view.dom.style.width;
    const from = clampWidth(startWidth);
    let width = from;

    const onMove = (move: PointerEvent) => {
      if (move.pointerId !== pointerId) return;
      width = clampWidth(startWidth + move.clientX - startX);
      setWidth(`${width}px`);
      if (!table) return;
      restoreTable(table);
      const growth = hit && growthFor(hit.table, hit.cell, width + chrome);
      if (growth) previewTable(table, growth);
    };
    const onUp = (up: PointerEvent) => {
      if (up.pointerId === pointerId) stop?.(true);
    };
    const onCancel = (cancel: PointerEvent) => {
      if (cancel.pointerId === pointerId) stop?.(false);
    };

    stop = (commit) => {
      stop = null;
      handle.removeEventListener("pointermove", onMove);
      handle.removeEventListener("pointerup", onUp);
      handle.removeEventListener("pointercancel", onCancel);
      handle.removeEventListener("lostpointercapture", onCancel);
      setWidth(styleWidth);
      if (table) restoreTable(table);
      // Compared after rounding and clamping: a jittery tap would otherwise write the drawn width over a larger stored one.
      if (!commit || width === from || !view.editor.isEditable) return;
      const at = view.getPos();
      if (at === undefined || view.node().attrs.url === "") return;
      commitCellImageResize(view.editor, at, width, chromeOf(view.dom.closest<HTMLElement>("td, th")));
    };

    handle.addEventListener("pointermove", onMove);
    handle.addEventListener("pointerup", onUp);
    handle.addEventListener("pointercancel", onCancel);
    handle.addEventListener("lostpointercapture", onCancel);
  };

  handle.addEventListener("pointerdown", onDown);

  return {
    destroy() {
      stop?.(false);
      handle.removeEventListener("pointerdown", onDown);
    },
  };
};
