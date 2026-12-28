import { INLINE_IMAGE_TYPE } from "./inline-image.js";

type Rec = Record<string, unknown>;
export const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);

export const isInlineImage = (n: unknown): n is Rec => isRec(n) && n.type === INLINE_IMAGE_TYPE;
// A table cell is either its inline content array or { type: "tableCell", content }.
const cellInline = (cell: unknown): unknown[] | null => (Array.isArray(cell) ? cell : isRec(cell) && Array.isArray(cell.content) ? cell.content : null);

const tableRows = (b: Rec): unknown[] | null =>
  b.type === "table" && isRec(b.content) && b.content.type === "tableContent" && Array.isArray(b.content.rows) ? b.content.rows : null;

export const tableCellInlines = (b: Rec): unknown[][] =>
  (tableRows(b) ?? []).flatMap(row => (isRec(row) && Array.isArray(row.cells) ? row.cells.map(cellInline).filter((c): c is unknown[] => c !== null) : []));

/** Copy-on-write: `fix` returns its argument for "no change", and with no cell changed `b` itself comes back. */
export function mapTableCellInlines(b: Rec, fix: (inline: unknown[]) => unknown[]): Rec {
  const before = tableRows(b);
  if (before === null) return b;
  let rows: unknown[] | undefined;
  for (const [ri, row] of before.entries()) {
    if (!isRec(row) || !Array.isArray(row.cells)) continue;
    const rowCells: unknown[] = row.cells;
    let cells: unknown[] | undefined;
    for (const [ci, cell] of rowCells.entries()) {
      const inline = cellInline(cell);
      if (inline === null) continue;
      const next = fix(inline);
      if (next !== inline) (cells ??= rowCells.slice())[ci] = isRec(cell) ? { ...cell, content: next } : next;
    }
    if (cells !== undefined) (rows ??= before.slice())[ri] = { ...row, cells };
  }
  return rows === undefined ? b : { ...b, content: { ...(b.content as Rec), rows } };
}
