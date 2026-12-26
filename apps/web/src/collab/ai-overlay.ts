import { Extension } from "@tiptap/core";
// Must be the same prosemirror-view copy BlockNote uses (see `code-block-caret`).
import { Decoration, DecorationSet } from "prosemirror-view";
import { createPmPlugin } from "./pm-plugin";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Transaction/EditorState types can't be imported: prosemirror-state isn't an apps/web dependency
type Any = any;

/** Class on the anchored (to-be-replaced) blocks while an overlay is shown. */
export const AI_OVERLAY_TARGET_CLASS = "kb-ai-overlay-target";
/** Class of the widget host element rendered right after the last anchored block. */
export const AI_OVERLAY_HOST_CLASS = "kb-ai-overlay-host";

interface OverlayState {
  blockIds: readonly string[];
  host: HTMLElement | null;
  /** Unique per `showAiOverlay`, so a second host replaces the first instead of ProseMirror reusing the old widget. */
  key: string;
  /** Computed when the overlay is set or the document changes, not on every view update. */
  decorations: DecorationSet;
}

const EMPTY: OverlayState = { blockIds: [], host: null, key: "", decorations: DecorationSet.empty };
let hostCounter = 0;
// `Plugin` isn't importable, so the plugin is found in `state.plugins` by this marker on its spec.
const MARKER = "knotebookAiOverlay";
const META = "knotebookAiOverlayMeta";

function findOverlayPlugin(state: Any): Any {
  return (state.plugins as Any[]).find((p) => p.spec?.[MARKER] === true);
}

/**
 * Decoration-only overlay: the preview never touches the document (no Y.Doc update, no auto version, no undo entry).
 * Marks the anchored blocks and puts a widget host after the last one; the caller portals its preview into the host.
 */
function buildDecorations(doc: Any, { blockIds, host, key }: Pick<OverlayState, "blockIds" | "host" | "key">): DecorationSet {
  if (host === null || blockIds.length === 0) return DecorationSet.empty;
  const wanted = new Set(blockIds);
  const decorations: Decoration[] = [];
  let lastEnd = -1;
  doc.descendants((node: Any, pos: number) => {
    // Side-by-side rows are `columnList` nodes, which carry the block id instead of a `blockContainer`.
    if ((node.type.name === "blockContainer" || node.type.name === "columnList") && wanted.has(node.attrs.id as string)) {
      decorations.push(Decoration.node(pos, pos + node.nodeSize, { class: AI_OVERLAY_TARGET_CLASS }));
      lastEnd = Math.max(lastEnd, pos + node.nodeSize);
      return false;
    }
    return true;
  });
  if (lastEnd < 0) return DecorationSet.empty;
  decorations.push(Decoration.widget(lastEnd, () => host, { side: -1, key: `kb-ai-overlay-${key}`, stopEvent: () => true, ignoreSelection: true }));
  return DecorationSet.create(doc, decorations);
}

export function createAiOverlayExtension(): Extension {
  return Extension.create({
    name: "knotebookAiOverlay",
    addProseMirrorPlugins() {
      return [
        createPmPlugin({
          [MARKER]: true,
          state: {
            init: () => EMPTY,
            apply: (tr: Any, value: OverlayState): OverlayState => {
              const next = tr.getMeta(META) as Pick<OverlayState, "blockIds" | "host" | "key"> | undefined;
              if (next !== undefined) return { ...next, decorations: buildDecorations(tr.doc, next) };
              // Rebuilt only when the document changes, so edits that move the blocks keep the overlay attached and typing elsewhere stays cheap.
              if (tr.docChanged && value.host !== null) return { ...value, decorations: buildDecorations(tr.doc, value) };
              return value;
            },
          },
          props: {
            decorations(this: Any, state: Any) {
              return (this.getState(state) as OverlayState | undefined)?.decorations ?? DecorationSet.empty;
            },
          },
        } as never) as never,
      ];
    },
  });
}

/**
 * Shows the overlay after `blockIds`; returns the host element to render the preview into, or `null` when the editor
 * has no overlay plugin (caller falls back to the in-box preview).
 */
export function showAiOverlay(view: Any, blockIds: readonly string[]): HTMLElement | null {
  if (findOverlayPlugin(view.state) === undefined) return null;
  const host = document.createElement("div");
  host.className = AI_OVERLAY_HOST_CLASS;
  host.contentEditable = "false";
  // The note editor's table handles only check that the target is inside the editor DOM, so mouse events from the preview would be
  // taken for events on the note's blocks. The side menu's mousemove listener is a capture-phase listener on
  // the document root, so it still runs; it finds no note block for the preview's ids and shows nothing.
  for (const type of ["mousemove", "mousedown", "dragstart"]) host.addEventListener(type, (e) => e.stopPropagation());
  hostCounter += 1;
  view.dispatch(view.state.tr.setMeta(META, { blockIds: [...blockIds], host, key: String(hostCounter) }).setMeta("addToHistory", false));
  return host;
}

/** Removes the overlay only if `host` is still the active one (a newer overlay is left alone). */
export function hideAiOverlay(view: Any, host: HTMLElement): void {
  if (view.isDestroyed) return;
  const plugin = findOverlayPlugin(view.state);
  if (plugin === undefined || (plugin.getState(view.state) as OverlayState).host !== host) return;
  view.dispatch(view.state.tr.setMeta(META, { blockIds: [], host: null, key: "" }).setMeta("addToHistory", false));
}
