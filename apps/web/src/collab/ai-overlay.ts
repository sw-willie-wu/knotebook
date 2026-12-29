import { Extension } from "@tiptap/core";
// Must be the same prosemirror-view copy BlockNote uses (see `code-block-caret`).
import { Decoration, DecorationSet } from "prosemirror-view";
import { createPmPlugin } from "./pm-plugin";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- Transaction/EditorState types can't be imported: prosemirror-state isn't an apps/web dependency
type Any = any;

/** Class on the anchored (to-be-replaced) blocks of a fading overlay. */
export const AI_OVERLAY_TARGET_CLASS = "kb-ai-overlay-target";
/** Class of the widget host element rendered next to the anchored blocks. */
export const AI_OVERLAY_HOST_CLASS = "kb-ai-overlay-host";

export interface AiOverlayOptions {
  /** Default `true`; `false` when the anchored blocks are not being replaced. */
  fade?: boolean;
  /** Puts the host ahead of the first anchored block instead of after the last one. */
  before?: boolean;
}

interface OverlayItem extends Required<AiOverlayOptions> {
  blockIds: readonly string[];
  host: HTMLElement;
  /** Unique per `showAiOverlay`, so ProseMirror never reuses one overlay's widget for another. */
  key: string;
}

interface OverlayState {
  items: ReadonlyMap<string, OverlayItem>;
  /** Computed when an overlay is added or removed or the document changes, not on every view update. */
  decorations: DecorationSet;
}

type OverlayMeta = { add: OverlayItem } | { remove: string };

const EMPTY: OverlayState = { items: new Map(), decorations: DecorationSet.empty };
let hostCounter = 0;
// `Plugin` isn't importable, so the plugin is found in `state.plugins` by this marker on its spec.
const MARKER = "knotebookAiOverlay";
const META = "knotebookAiOverlayMeta";

function findOverlayPlugin(state: Any): Any {
  return (state.plugins as Any[]).find((p) => p.spec?.[MARKER] === true);
}

function decorationsFor(doc: Any, { blockIds, host, key, fade, before }: OverlayItem): Decoration[] {
  const wanted = new Set(blockIds);
  const decorations: Decoration[] = [];
  let firstStart = -1;
  let lastEnd = -1;
  doc.descendants((node: Any, pos: number) => {
    // Side-by-side rows are `columnList` nodes, which carry the block id instead of a `blockContainer`.
    if ((node.type.name === "blockContainer" || node.type.name === "columnList") && wanted.has(node.attrs.id as string)) {
      if (fade) decorations.push(Decoration.node(pos, pos + node.nodeSize, { class: AI_OVERLAY_TARGET_CLASS }));
      if (firstStart < 0) firstStart = pos;
      lastEnd = Math.max(lastEnd, pos + node.nodeSize);
      return false;
    }
    return true;
  });
  if (lastEnd < 0) return [];
  // The end of one block is the start of the next: the smaller `side` keeps what follows a block ahead of what precedes its neighbour.
  const spec = { side: before ? -1 : -2, key: `kb-ai-overlay-${key}`, stopEvent: () => true, ignoreSelection: true };
  decorations.push(Decoration.widget(before ? firstStart : lastEnd, () => host, spec));
  return decorations;
}

/**
 * Decoration-only overlays: a preview never touches the document (no Y.Doc update, no auto version, no undo entry).
 * Each one marks its anchored blocks and adds a widget host next to them; the caller portals its preview into the host.
 */
function buildState(doc: Any, items: ReadonlyMap<string, OverlayItem>): OverlayState {
  const decorations = Array.from(items.values()).flatMap((item) => decorationsFor(doc, item));
  return { items, decorations: decorations.length === 0 ? DecorationSet.empty : DecorationSet.create(doc, decorations) };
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
              const meta = tr.getMeta(META) as OverlayMeta | undefined;
              if (meta !== undefined) {
                const items = new Map(value.items);
                if ("add" in meta) items.set(meta.add.key, meta.add);
                else items.delete(meta.remove);
                return buildState(tr.doc, items);
              }
              // Rebuilt only when the document changes, so edits that move the blocks keep the overlays attached and typing elsewhere stays cheap.
              if (tr.docChanged && value.items.size > 0) return buildState(tr.doc, value.items);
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
 * Adds an overlay at `blockIds`, next to any already shown; returns the host element to render the preview into, or `null` when the
 * editor has no overlay plugin (caller falls back to the in-box preview).
 */
export function showAiOverlay(view: Any, blockIds: readonly string[], opts: AiOverlayOptions = {}): HTMLElement | null {
  if (findOverlayPlugin(view.state) === undefined) return null;
  const host = document.createElement("div");
  host.className = AI_OVERLAY_HOST_CLASS;
  host.contentEditable = "false";
  // The note editor's table handles only check that the target is inside the editor DOM, so mouse events from the preview would be
  // taken for events on the note's blocks. The side menu's mousemove listener is a capture-phase listener on
  // the document root, so it still runs; it finds no note block for the preview's ids and shows nothing.
  for (const type of ["mousemove", "mousedown", "dragstart"]) host.addEventListener(type, (e) => e.stopPropagation());
  hostCounter += 1;
  const item: OverlayItem = { blockIds: [...blockIds], host, key: String(hostCounter), fade: opts.fade ?? true, before: opts.before ?? false };
  view.dispatch(view.state.tr.setMeta(META, { add: item }).setMeta("addToHistory", false));
  return host;
}

/** Removes the overlay that owns `host`; the others stay. */
export function hideAiOverlay(view: Any, host: HTMLElement): void {
  if (view.isDestroyed) return;
  const plugin = findOverlayPlugin(view.state);
  if (plugin === undefined) return;
  const item = Array.from((plugin.getState(view.state) as OverlayState).items.values()).find((i) => i.host === host);
  if (item === undefined) return;
  view.dispatch(view.state.tr.setMeta(META, { remove: item.key }).setMeta("addToHistory", false));
}
