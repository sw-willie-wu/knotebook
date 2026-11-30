import { readFileSync } from "node:fs";
import * as Y from "yjs";
import { BlockNoteEditor } from "@blocknote/core";
import { withCollaboration } from "@blocknote/core/yjs";
import { INLINE_IMAGE_TYPE, YDOC_FRAGMENT, type InlineImageAttrs } from "@knotebook/shared";
import { noteSchema } from "@/collab/schema";
import type { EditorRef } from "@/components/wikilink/menu";
import type { AnyEditor, PartialBlockLike } from "./columns-fixtures";

export const cellImageUrl = (n: number): string => `/api/uploads/00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;

/** A cell is a string (its text) or a list of strings and images; an image item is a partial inlineImage props object. */
export type CellImageCell = string | ReadonlyArray<string | Partial<InlineImageAttrs>>;

const cellContent = (cell: CellImageCell) =>
  (typeof cell === "string" ? [cell] : cell)
    .filter((item) => item !== "")
    .map((item) => (typeof item === "string" ? { type: "text", text: item, styles: {} } : { type: INLINE_IMAGE_TYPE, props: item }));

export function tableWithImages(rows: ReadonlyArray<ReadonlyArray<CellImageCell>>, id?: string): PartialBlockLike {
  return {
    ...(id === undefined ? {} : { id }),
    type: "table",
    content: { type: "tableContent", rows: rows.map((cells) => ({ cells: cells.map(cellContent) })) },
  } as PartialBlockLike;
}

export function cellImagePositions(editor: AnyEditor): number[] {
  const out: number[] = [];
  editor.prosemirrorState.doc.descendants((node, pos) => {
    if (node.type.name === INLINE_IMAGE_TYPE) out.push(pos);
  });
  return out;
}

export function cellImageDom(editor: AnyEditor, pos: number): HTMLSpanElement {
  const dom = editor.prosemirrorView!.nodeDOM(pos);
  if (!(dom instanceof HTMLSpanElement)) throw new Error(`cellImageDom: no node view at ${pos}`);
  return dom;
}

/** NodeSelection through `fromJSON({ type: "node" })`: apps/web can't get prosemirror-state values. */
export function selectCellImage(editor: AnyEditor, pos: number): void {
  const view = editor.prosemirrorView!;
  let base = view.state.selection.constructor as unknown as object;
  for (let parent = Object.getPrototypeOf(base); parent && parent !== Function.prototype; parent = Object.getPrototypeOf(base)) base = parent;
  const sel = (base as { fromJSON(doc: unknown, json: unknown): never }).fromJSON(view.state.doc, { type: "node", anchor: pos });
  view.dispatch(view.state.tr.setSelection(sel));
}

const tick = () => new Promise((resolve) => setTimeout(resolve, 50));

/**
 * Two collab editors on `noteSchema`, each with its own Y.Doc, synced through `Y.applyUpdate` by `sync()`. `extensions` are mounted on both
 * (a function receives that editor's `editorRef`). The caller runs `destroy()`.
 */
export async function cellImageCollabPair(
  initial: PartialBlockLike[],
  opts: { extensions?: unknown[] | ((editorRef: EditorRef) => unknown[]) } = {},
): Promise<{ a: AnyEditor; b: AnyEditor; sync(): Promise<void>; destroy(): void }> {
  const d1 = new Y.Doc();
  const d2 = new Y.Doc();
  const cleanups: (() => void)[] = [];
  const make = (doc: Y.Doc, n: number): AnyEditor => {
    const editorRef: EditorRef = { current: null };
    const extensions = typeof opts.extensions === "function" ? opts.extensions(editorRef) : (opts.extensions ?? []);
    const editor = BlockNoteEditor.create(
      withCollaboration({
        schema: noteSchema,
        collaboration: {
          provider: { awareness: undefined },
          fragment: doc.getXmlFragment(YDOC_FRAGMENT),
          user: { id: `u${n}`, name: `User ${n}`, color: "hsl(0 65% 45%)" },
        },
        _tiptapOptions: { extensions },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- withCollaboration's option type requires the full schema triple
      } as any),
      // eslint-disable-next-line @typescript-eslint/no-explicit-any -- same as above
    ) as any as AnyEditor;
    editorRef.current = editor;
    const el = document.createElement("div");
    document.body.appendChild(el);
    editor.mount(el);
    cleanups.push(() => {
      editor.unmount();
      el.remove();
      doc.destroy();
    });
    return editor;
  };
  const a = make(d1, 1);
  await tick();
  a.replaceBlocks(a.document, initial);
  await tick();
  Y.applyUpdate(d2, Y.encodeStateAsUpdate(d1));
  const b = make(d2, 2);
  await tick();
  const sync = async () => {
    const u1 = Y.encodeStateAsUpdate(d1, Y.encodeStateVector(d2));
    const u2 = Y.encodeStateAsUpdate(d2, Y.encodeStateVector(d1));
    Y.applyUpdate(d2, u1);
    Y.applyUpdate(d1, u2);
    await tick();
  };
  return {
    a,
    b,
    sync,
    destroy() {
      while (cleanups.length) cleanups.pop()!();
    },
  };
}

/** Splits CSS text into top-level blocks: `[prelude, body]`; statements ending in `;` (`@import`, `@plugin`) are skipped. */
function topLevelBlocks(css: string): Array<[string, string]> {
  const out: Array<[string, string]> = [];
  let i = 0;
  while (i < css.length) {
    const brace = css.indexOf("{", i);
    const semi = css.indexOf(";", i);
    if (brace === -1) break;
    if (semi !== -1 && semi < brace) {
      i = semi + 1;
      continue;
    }
    let depth = 1;
    let j = brace + 1;
    for (; j < css.length && depth > 0; j++) {
      if (css[j] === "{") depth++;
      else if (css[j] === "}") depth--;
    }
    out.push([css.slice(i, brace).trim(), css.slice(brace + 1, j - 1)]);
    i = j;
  }
  return out;
}

function pickCellImageRules(css: string): string {
  const picked: string[] = [];
  for (const [prelude, body] of topLevelBlocks(css)) {
    if (prelude.startsWith("@media") || prelude.startsWith("@supports")) {
      const inner = pickCellImageRules(body);
      if (inner !== "") picked.push(`${prelude} {\n${inner}\n}`);
    } else if (!prelude.startsWith("@") && prelude.includes("kb-cell-image")) {
      picked.push(`${prelude} {${body}}`);
    }
  }
  return picked.join("\n");
}

/** Every rule of the real `src/index.css` whose selector mentions `kb-cell-image`, with its `@media`/`@supports` wrappers, for injecting into a `<style>`. */
export function cellImageCss(): string {
  const css = readFileSync(`${process.cwd()}/src/index.css`, "utf8").replace(/\r\n/g, "\n").replace(/\/\*[\s\S]*?\*\//g, "");
  return pickCellImageRules(css);
}
