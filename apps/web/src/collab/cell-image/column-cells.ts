import type { PMNode } from "./node-view";

export interface CellSlot {
  pos: number;
  node: PMNode;
  colStart: number;
  colspan: number;
}

const CELL_TYPES = new Set(["tableCell", "tableHeader"]);

const spanOf = (node: PMNode, attr: "colspan" | "rowspan"): number => {
  const value = node.attrs[attr] as unknown;
  return typeof value === "number" && value > 1 ? value : 1;
};

// Same placement as prosemirror-tables' TableMap: a cell takes the first free column of its row, after the cells that rowspan into it.
function slotsOf(table: PMNode, tablePos: number): CellSlot[] {
  const slots: CellSlot[] = [];
  const taken: boolean[][] = [];
  let rowPos = tablePos + 1;
  table.forEach((row, _offset, r) => {
    const occupied = (taken[r] ??= []);
    let col = 0;
    row.forEach((cell, cellOffset) => {
      while (occupied[col]) col++;
      const colspan = spanOf(cell, "colspan");
      const rowspan = spanOf(cell, "rowspan");
      for (let dr = 0; dr < rowspan; dr++) {
        const line = (taken[r + dr] ??= []);
        for (let dc = 0; dc < colspan; dc++) line[col + dc] = true;
      }
      slots.push({ pos: rowPos + 1 + cellOffset, node: cell, colStart: col, colspan });
      col += colspan;
    });
    rowPos += row.nodeSize;
  });
  return slots;
}

export function cellAt(doc: PMNode, imagePos: number): { tablePos: number; table: PMNode; cell: CellSlot } | null {
  if (imagePos < 0 || imagePos > doc.content.size) return null;
  const $pos = doc.resolve(imagePos);
  let cellPos = -1;
  for (let depth = $pos.depth; depth > 0; depth--) {
    const node = $pos.node(depth);
    if (cellPos === -1 && CELL_TYPES.has(node.type.name)) cellPos = $pos.before(depth);
    else if (cellPos !== -1 && node.type.name === "table") {
      const tablePos = $pos.before(depth);
      const cell = slotsOf(node, tablePos).find((slot) => slot.pos === cellPos);
      return cell ? { tablePos, table: node, cell } : null;
    }
  }
  return null;
}

export function cellsInColumn(table: PMNode, tablePos: number, col: number): CellSlot[] {
  return slotsOf(table, tablePos).filter((slot) => slot.colStart <= col && col < slot.colStart + slot.colspan);
}

// The first row, because that is where TableView reads the widths it draws (`<col>` and the table's min-width).
export function columnWidthOf(table: PMNode, col: number): number | null {
  if (table.childCount === 0) return null;
  const row = table.child(0);
  let start = 0;
  for (let i = 0; i < row.childCount; i++) {
    const cell = row.child(i);
    const colspan = spanOf(cell, "colspan");
    if (col < start + colspan) {
      const widths = cell.attrs.colwidth as unknown;
      const value = Array.isArray(widths) ? (widths[col - start] as unknown) : null;
      return typeof value === "number" && value > 0 ? value : null;
    }
    start += colspan;
  }
  return null;
}
