import type { BlockNoteEditor } from "@blocknote/core";
import type { NodeViewRendererProps } from "@tiptap/core";
import type { NodeView } from "prosemirror-view";
import { CELL_IMAGE_ATTR, CELL_IMAGE_PENDING_ATTR, INLINE_IMAGE_TYPE, type InlineImageAttrs } from "@knotebook/shared";
import { safeMediaUrl } from "@/lib/media-url";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote's three generic parameters (repo convention)
type AnyEditor = BlockNoteEditor<any, any, any>;
export type PMNode = NodeViewRendererProps["node"];

/** `img` and `status` follow the node: switching between placeholder and image replaces them, so read them when needed. */
export interface CellImageView {
  dom: HTMLSpanElement;
  img: HTMLImageElement | null;
  status: HTMLElement | null;
  node(): PMNode;
  getPos(): number | undefined;
  editor: AnyEditor;
}

/**
 * Called once per node view. A part always builds its own element (marked `data-kb-cell-image-part`) under `view.dom`, whatever the node's
 * current state, and follows later states in `update`: an upload finishing changes the url in place, so a part that skipped creation would never appear.
 */
export type CellImagePart = (view: CellImageView) => { update?(node: PMNode): void; destroy?(): void } | null;

const parts: CellImagePart[] = [];

export function registerCellImagePart(part: CellImagePart): () => void {
  parts.push(part);
  return () => {
    const i = parts.indexOf(part);
    if (i !== -1) parts.splice(i, 1);
  };
}

const PART_SELECTOR = "[data-kb-cell-image-part]";

export function createCellImageNodeView(props: NodeViewRendererProps, editor: AnyEditor): NodeView {
  let node = props.node;
  let selected = false;
  let srcRequest = 0;
  const attrs = () => node.attrs as InlineImageAttrs;

  const dom = document.createElement("span");
  dom.className = "kb-cell-image";
  dom.setAttribute("contenteditable", "false");
  dom.setAttribute(CELL_IMAGE_ATTR, INLINE_IMAGE_TYPE);

  const view: CellImageView = {
    dom,
    img: null,
    status: null,
    node: () => node,
    getPos: () => props.getPos(),
    editor,
  };

  const applyWidth = () => {
    const width = `${attrs().width}px`;
    dom.style.width = width;
    if (view.img) view.img.style.width = width;
  };

  const loadSrc = (img: HTMLImageElement) => {
    const url = attrs().url;
    const request = ++srcRequest;
    const resolved = editor.resolveFileUrl ? editor.resolveFileUrl(url) : Promise.resolve(safeMediaUrl(url));
    // A url changed while resolving must not be overwritten by the older answer.
    void resolved.then(
      (src) => {
        if (request === srcRequest && view.img === img) img.src = src;
      },
      () => {},
    );
  };

  // Only the img and the status box are swapped; part elements stay where they are.
  const applyState = () => {
    if (attrs().url === "") {
      srcRequest++;
      view.img?.remove();
      view.img = null;
      if (!view.status) {
        view.status = document.createElement("span");
        view.status.className = "kb-cell-image-status";
        dom.prepend(view.status);
      }
      dom.setAttribute(CELL_IMAGE_PENDING_ATTR, "");
    } else {
      view.status?.remove();
      view.status = null;
      if (!view.img) {
        view.img = document.createElement("img");
        view.img.draggable = selected;
        dom.prepend(view.img);
      }
      view.img.alt = attrs().name;
      dom.removeAttribute(CELL_IMAGE_PENDING_ATTR);
      loadSrc(view.img);
    }
    applyWidth();
  };

  applyState();
  // Prevents a drag of an upload placeholder: PM marks a selected node's DOM draggable on mousedown, whatever selectNode did.
  dom.addEventListener(
    "dragstart",
    (event) => {
      if (attrs().url === "") event.preventDefault();
    },
    true,
  );

  const hooks = parts.map((part) => part(view)).filter((hook) => hook !== null);

  return {
    dom,
    update(next) {
      if (next.type !== node.type) return false;
      const prev = node.attrs as InlineImageAttrs;
      node = next;
      const now = attrs();
      if (prev.url !== now.url) applyState();
      else {
        if (prev.width !== now.width) applyWidth();
        if (prev.name !== now.name && view.img) view.img.alt = now.name;
      }
      for (const hook of hooks) hook.update?.(next);
      return true;
    },
    // Replaces PM's default, which would make the wrapper draggable: then a drag from a part (handle, status bar) would move the node.
    selectNode() {
      selected = true;
      dom.classList.add("ProseMirror-selectednode");
      if (view.img) view.img.draggable = true;
    },
    deselectNode() {
      selected = false;
      dom.classList.remove("ProseMirror-selectednode");
      if (view.img) view.img.draggable = false;
    },
    // PM marks a selected node view draggable on mousedown; without this a press on the handle starts a node drag instead of a resize.
    stopEvent(event) {
      const target = event.target instanceof Element ? event.target : ((event.target as Node | null)?.parentElement ?? null);
      return !!target && dom.contains(target) && target.closest(PART_SELECTOR) !== null;
    },
    ignoreMutation: () => true,
    destroy() {
      srcRequest++;
      for (const hook of hooks) hook.destroy?.();
    },
  };
}
