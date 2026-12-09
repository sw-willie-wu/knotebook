import {
  COLUMN_LIST_TYPE,
  COLUMN_TYPE,
  CONTINUE_WRITING_ACTION_ID,
  INLINE_IMAGE_DEFAULT_WIDTH,
  INLINE_IMAGE_TYPE,
  SUMMARIZE_ACTION_ID,
  clampSizePx,
} from "@knotebook/shared";

export interface LayoutBlock {
  id?: string;
  type: string;
  props?: Record<string, unknown>;
  content?: unknown;
  children?: LayoutBlock[];
}

export type LayoutNotice = "restored" | "lost";

// Their results are not the original's blocks one for one, so slot matching would put unrelated blocks into columns.
const NO_REWRAP_ACTIONS: ReadonlySet<string> = new Set([SUMMARIZE_ACTION_ID, CONTINUE_WRITING_ACTION_ID]);
const SIZED_MEDIA = new Set(["image", "video"]);
const FILE_TYPES = new Set(["image", "video", "audio", "file"]);

type Rec = Record<string, unknown>;
const isRec = (v: unknown): v is Rec => typeof v === "object" && v !== null && !Array.isArray(v);
const urlOf = (b: LayoutBlock): unknown => b.props?.url;
const hasWidth = (v: unknown): v is number => typeof v === "number" && Number.isFinite(v) && v > 0;
// Stored widths can be fractional or out of range (native resize handles keep raw pixels), but Apply accepts only the
// integer form the request showed the model, so a restored width is clamped the same way.
const writableWidth = (v: unknown): number | null => (hasWidth(v) ? clampSizePx(v) : null);

function walk(blocks: readonly LayoutBlock[], visit: (b: LayoutBlock) => void): void {
  for (const b of blocks) {
    visit(b);
    if (b.children) walk(b.children, visit);
  }
}

function mapBlocks<B extends LayoutBlock>(blocks: B[], fix: (b: B) => B): B[] {
  let out: B[] | undefined;
  blocks.forEach((orig, i) => {
    let next = fix(orig);
    if (next.children && next.children.length > 0) {
      const kids = mapBlocks(next.children as B[], fix);
      if (kids !== next.children) next = { ...next, children: kids };
    }
    if (next !== orig) (out ??= blocks.slice())[i] = next;
  });
  return out ?? blocks;
}

const tableColumnWidths = (b: LayoutBlock): unknown[] | null =>
  b.type === "table" && isRec(b.content) && Array.isArray(b.content.columnWidths) ? b.content.columnWidths : null;

function cellImages(b: LayoutBlock): Rec[] {
  if (b.type !== "table" || !isRec(b.content) || !Array.isArray(b.content.rows)) return [];
  const out: Rec[] = [];
  for (const row of b.content.rows) {
    if (!isRec(row) || !Array.isArray(row.cells)) continue;
    for (const cell of row.cells) {
      const inline = Array.isArray(cell) ? cell : isRec(cell) && Array.isArray(cell.content) ? cell.content : [];
      for (const n of inline) if (isRec(n) && n.type === INLINE_IMAGE_TYPE && isRec(n.props)) out.push(n);
    }
  }
  return out;
}

function mapCellImages(b: LayoutBlock, fix: (img: Rec) => Rec): LayoutBlock {
  if (b.type !== "table" || !isRec(b.content) || !Array.isArray(b.content.rows)) return b;
  let changed = false;
  const rows = b.content.rows.map((row: unknown) => {
    if (!isRec(row) || !Array.isArray(row.cells)) return row;
    const before: unknown[] = row.cells;
    const cells = before.map((cell) => {
      const inline = Array.isArray(cell) ? cell : isRec(cell) && Array.isArray(cell.content) ? cell.content : null;
      if (inline === null) return cell;
      const next = inline.map((n: unknown) => (isRec(n) && n.type === INLINE_IMAGE_TYPE && isRec(n.props) ? fix(n) : n));
      if (next.every((n, i) => n === inline[i])) return cell;
      changed = true;
      return Array.isArray(cell) ? next : { ...(cell as Rec), content: next };
    });
    return cells.every((c, i) => c === before[i]) ? row : { ...row, cells };
  });
  return changed ? { ...b, content: { ...b.content, rows } } : b;
}

// In order of appearance: the n-th copy of a url in the result takes the n-th original's width (the last one past the end).
function widthsByUrl(entries: Iterable<[unknown, unknown]>): Map<string, unknown[]> {
  const map = new Map<string, unknown[]>();
  for (const [url, width] of entries) {
    if (typeof url !== "string" || url === "") continue;
    const list = map.get(url) ?? [];
    list.push(width);
    map.set(url, list);
  }
  return map;
}

function takeFrom(map: Map<string, unknown[]>, seen: Map<string, number>, url: unknown): unknown {
  if (typeof url !== "string") return undefined;
  const list = map.get(url);
  if (!list) return undefined;
  const n = seen.get(url) ?? 0;
  seen.set(url, n + 1);
  return list[Math.min(n, list.length - 1)];
}

function mediaEntries(blocks: readonly LayoutBlock[]): [unknown, unknown][] {
  const out: [unknown, unknown][] = [];
  walk(blocks, (b) => {
    if (SIZED_MEDIA.has(b.type)) out.push([urlOf(b), b.props?.previewWidth]);
  });
  return out;
}

function cellImageEntries(blocks: readonly LayoutBlock[]): [unknown, unknown][] {
  const out: [unknown, unknown][] = [];
  walk(blocks, (b) => {
    for (const img of cellImages(b)) out.push([(img.props as Rec).url, (img.props as Rec).width]);
  });
  return out;
}

function tablesOf(blocks: readonly LayoutBlock[]): LayoutBlock[] {
  const out: LayoutBlock[] = [];
  walk(blocks, (b) => {
    if (tableColumnWidths(b) !== null) out.push(b);
  });
  return out;
}

function restoreWidths<B extends LayoutBlock>(original: readonly LayoutBlock[], result: B[]): B[] {
  const media = widthsByUrl(mediaEntries(original));
  const cells = widthsByUrl(cellImageEntries(original));
  const mediaSeen = new Map<string, number>();
  const cellSeen = new Map<string, number>();
  const origTables = tablesOf(original);
  const resultTableCount = tablesOf(result).length;
  let tableIndex = 0;
  return mapBlocks(result, (b) => {
    let next: LayoutBlock = b;
    if (SIZED_MEDIA.has(b.type)) {
      const width = writableWidth(takeFrom(media, mediaSeen, urlOf(b)));
      if (b.props?.previewWidth === undefined && width !== null) next = { ...next, props: { ...next.props, previewWidth: width } };
    }
    const widths = tableColumnWidths(b);
    if (widths !== null) {
      const orig = origTables.length === resultTableCount ? origTables[tableIndex] : undefined;
      tableIndex += 1;
      const origWidths = orig ? tableColumnWidths(orig)! : null;
      if (origWidths && origWidths.length === widths.length && !widths.some(hasWidth) && origWidths.some(hasWidth)) {
        next = { ...next, content: { ...(next.content as Rec), columnWidths: origWidths.map((w) => writableWidth(w) ?? undefined) } };
      }
      next = mapCellImages(next, (img) => {
        const props = img.props as Rec;
        const width = writableWidth(takeFrom(cells, cellSeen, props.url));
        // The parser gives a cell image without a width this default, so it can't be told from one the model wrote as 160.
        if (props.width !== INLINE_IMAGE_DEFAULT_WIDTH || width === null || width === INLINE_IMAGE_DEFAULT_WIDTH) return img;
        return { ...img, props: { ...props, width } };
      });
    }
    return next as B;
  });
}

const isEmptyParagraph = (b: LayoutBlock): boolean =>
  b.type === "paragraph" && (!Array.isArray(b.content) || b.content.length === 0) && (b.children?.length ?? 0) === 0;

function sameKind(orig: LayoutBlock, res: LayoutBlock): boolean {
  if (orig.type !== res.type) return false;
  return !FILE_TYPES.has(orig.type) || urlOf(orig) === urlOf(res);
}

// Knowledge lives only on top-level headings, so a heading carrying it must not be moved into a column.
const hasKnowledge = (b: LayoutBlock): boolean => typeof b.props?.knowledgeId === "string" && b.props.knowledgeId !== "";

function rewrapColumns<B extends LayoutBlock>(original: readonly LayoutBlock[], result: B[]): B[] | null {
  if (!original.some((b) => b.type === COLUMN_LIST_TYPE) || result.some((b) => b.type === COLUMN_LIST_TYPE)) return null;
  let next = 0;
  const take = (orig: LayoutBlock, inColumn: boolean): B | null => {
    const res = result[next];
    if (res === undefined || !sameKind(orig, res) || (inColumn && hasKnowledge(res))) return null;
    next += 1;
    return res;
  };
  const out: B[] = [];
  for (const block of original) {
    if (block.type !== COLUMN_LIST_TYPE) {
      if (isEmptyParagraph(block)) continue;
      const res = take(block, false);
      if (res === null) return null;
      out.push(res);
      continue;
    }
    const columns: LayoutBlock[] = [];
    for (const column of block.children ?? []) {
      if (column.type !== COLUMN_TYPE) return null;
      const kids = column.children ?? [];
      const placed: LayoutBlock[] = [];
      for (const child of kids) {
        if (isEmptyParagraph(child)) continue;
        const res = take(child, true);
        if (res === null) return null;
        placed.push(res);
      }
      // Reusing the column's own empty paragraph keeps its id, so the preview pairs it as unchanged.
      if (placed.length === 0) placed.push(kids.find(isEmptyParagraph) ?? { type: "paragraph", content: [], children: [] });
      columns.push({ ...column, children: placed });
    }
    out.push({ ...block, children: columns } as unknown as B);
  }
  return next === result.length ? out : null;
}

// Rebuilt rows keep the original row and column ids: the preview pairs rows and columns by id only, so new ids would show
// the whole row as deleted and added again.
export function restoreLayout<B extends LayoutBlock>(
  original: readonly LayoutBlock[],
  result: B[],
  opts: { actionId: string },
): { blocks: B[]; rewrapped: boolean } {
  const rewrapped = NO_REWRAP_ACTIONS.has(opts.actionId) ? null : rewrapColumns(original, result);
  return { blocks: restoreWidths(original, rewrapped ?? result), rewrapped: rewrapped !== null };
}

function countLayout(blocks: readonly LayoutBlock[]): { rows: number; columns: number; tables: number; sizedTables: number } {
  let rows = 0;
  let columns = 0;
  let tables = 0;
  let sizedTables = 0;
  walk(blocks, (b) => {
    if (b.type === COLUMN_LIST_TYPE) rows += 1;
    else if (b.type === COLUMN_TYPE) columns += 1;
    else if (tableColumnWidths(b) !== null) {
      tables += 1;
      if (tableColumnWidths(b)!.some(hasWidth)) sizedTables += 1;
    }
  });
  return { rows, columns, tables, sizedTables };
}

// Compared after the rounding restore applies: a stored 160.2 comes back as the parser's default 160, which is no size lost.
const isSizedCellWidth = (w: unknown): boolean => {
  const width = writableWidth(w);
  return width !== null && width !== INLINE_IMAGE_DEFAULT_WIDTH;
};

export function layoutLost(original: readonly LayoutBlock[], final: readonly LayoutBlock[]): boolean {
  const before = countLayout(original);
  const after = countLayout(final);
  // An element the result leaves out altogether is a removal the preview shows, not a lost size. Tables can only be compared by count, so a table counts as lost only up to the number the result still has.
  if (after.rows < before.rows || after.columns < before.columns || after.sizedTables < Math.min(before.sizedTables, after.tables)) return true;
  const lostMedia = lostWidth(mediaEntries(original), mediaEntries(final), hasWidth, (w) => w === undefined);
  const lostCells = lostWidth(
    cellImageEntries(original),
    cellImageEntries(final),
    isSizedCellWidth,
    (w) => w === INLINE_IMAGE_DEFAULT_WIDTH,
  );
  return lostMedia || lostCells;
}

// Pairs copies of a url the way restoreWidths does, so an original copy that had no width can't count as lost.
function lostWidth(
  original: [unknown, unknown][],
  final: [unknown, unknown][],
  sized: (w: unknown) => boolean,
  unsized: (w: unknown) => boolean,
): boolean {
  const widths = widthsByUrl(original);
  const seen = new Map<string, number>();
  return final.some(([url, w]) => {
    const orig = takeFrom(widths, seen, url);
    return orig !== undefined && sized(orig) && unsized(w);
  });
}

export function layoutNoticeOf(original: readonly LayoutBlock[], final: readonly LayoutBlock[], rewrapped: boolean): LayoutNotice | null {
  if (layoutLost(original, final)) return "lost";
  return rewrapped ? "restored" : null;
}
