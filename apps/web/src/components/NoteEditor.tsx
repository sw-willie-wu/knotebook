// This one import is enough: it @imports the mantine theme and `@blocknote/react` styles. `@blocknote/core/fonts/inter.css` is deliberately not imported (Latin-only woff that only grows the bundle for a CJK UI); fonts come from the app CSS.
import "@blocknote/mantine/style.css";
import { useCallback, useEffect, useMemo, useRef, useState, type MouseEvent, type ReactNode, type RefObject } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import type * as Y from "yjs";
import type { HocuspocusProvider } from "@hocuspocus/provider";
import { createCursorScroller, type CursorScroller } from "@/collab/cursor-scroll";
import { gateLocalCursor } from "@/collab/cursor-gate";
import { clearNodeSelectionAt, type BlankClickView } from "@/collab/blank-click";
import { collabUserColor } from "@knotebook/shared";
import { BlockNoteEditor, filterSuggestionItems, SuggestionMenu } from "@blocknote/core";
import { SideMenuExtension } from "@blocknote/core/extensions";
import { withCollaboration } from "@blocknote/core/yjs";
import {
  FilePanelController,
  GridSuggestionMenuController,
  SideMenuController,
  SuggestionMenuController,
  TableHandlesController,
  useCreateBlockNote,
  type DefaultReactSuggestionItem,
  type FloatingUIOptions,
} from "@blocknote/react";
import { BlockNoteView } from "@blocknote/mantine";
import type { NoteDto } from "@knotebook/shared";
import { useCreateNote, useNotes } from "@/api/notes";
import { classifyMediaTransfer, type BlockedTransferReason } from "@/collab/schema";
import { narrowTransfer } from "@/collab/narrow-transfer";
import { bindUploadNote } from "@/collab/upload-block-status";
import { createCodeBlockCaretExtension } from "@/collab/code-block-caret";
import { createCellImageKeymapExtension } from "@/collab/cell-image/keymap";
import { createMermaidFenceExtension } from "@/collab/mermaid-fence";
import { createMathFenceExtension } from "@/collab/math-fence";
import { createFrameFenceExtension } from "@/collab/frame-fence";
import { createColumnEdgeKeymapExtension } from "@/collab/columns/edge-keymap";
import { createNodeSelectionEnterExtension } from "@/collab/node-selection-enter";
import { endBlockDrop } from "@/collab/columns/drag-source";
import { blockMoveDrop, edgeDrop, emptyColumnDrop, withGutterFileDrop } from "@/collab/columns/edge-drop";
import { createColumnsPasteExtension, withColumnsDropPoint } from "@/collab/columns/paste-rule";
import { markOrKeep } from "@/collab/cell-image/paste-marking";
import { cellImageDrop, computeCellAwareDropPosition, separateCellImageDropUndo } from "@/collab/cell-image/block-drop";
import { createCellImageLeaveExtension } from "@/collab/cell-image/leave-cell";
import { buildCollabEditorBase } from "@/collab/editor-options";
import { createAiOverlayExtension } from "@/collab/ai-overlay";
import { createKnowledgeDecorationExtension } from "@/collab/knowledge-decorations";
import { createKnowledgeEnterExtension } from "@/collab/knowledge-enter";
import { createRedoShortcutExtension } from "@/collab/redo-shortcut";
import { createKnowledgeIdExtension } from "@/collab/knowledge-ids";
import { createMarkdownLinkExtension } from "@/collab/markdown-link";
import { handleHashTagInput, type HashTagBatchInput, type HashTagHooks, type HashTagHooksRef } from "@/collab/hash-tag-input";
import { createHashTagPasteHook } from "@/collab/hash-tag-paste";
import { combinePasteHooks, createMarkdownPasteHandler } from "@/collab/paste";
import { createImagesDroppedNotice, withoutLocalImages } from "@/collab/pasted-images";
import { createSiteLinkConvertExtension, createSiteLinkEnv, createSiteLinkPasteHook, withSiteLinkDrop, type SiteLinkEnvRef } from "@/collab/site-link-convert";
import { createTourTransactionFilterExtension } from "@/collab/tour-transaction-filter";
import { collabUndoManager, useCollabUndoLifeline } from "@/collab/undo";
import { usePageUndoShortcut } from "@/collab/page-undo";
import type { TagEntryOptions } from "@/components/tags/tag-entry";
import { PHONE_SLASH_MENU_FLOATING_OPTIONS, buildSlashMenuItems, withoutSlashBadges } from "@/components/slash-menu";
import { LinkDialog } from "@/components/LinkDialog";
import { FrameRunContext } from "@/components/frame/context";
import { linkAtSelection } from "@/components/editor/link-at-selection";
import { toast } from "@/components/ui/toast";
import { cardSurface } from "@/components/ui/card";
import { ARTICLE_COLUMN_PADDING, ARTICLE_TEXT_INSET, articleColumn, articleColumnState } from "@/components/ui/article-column";
import { useNoteWidth } from "@/components/note-width";
import { cn } from "@/lib/utils";
import { useIsOutlineCompact, useIsPhone } from "@/lib/layout-tiers";
import { usePanelFloats, usePanelPlacementMode } from "@/lib/panel-placement";
import { useSplitPanelHost } from "@/lib/split-panel-host";
import { stickyTopInset, useStickyTopVar, useTierScrollAnchor } from "@/lib/page-scroll";
import { useTableScrollHint } from "@/lib/table-scroll-hint";
import { useTheme } from "@/theme";
import { buildWikilinkMenuItems, type EditorRef } from "@/components/wikilink/menu";
import { safeMediaUrl } from "@/lib/media-url";
import { createUploadFile, type Translate } from "@/uploads/upload-file";
import { unknownPrecheckCtx, type PrecheckCtx } from "@/uploads/precheck";
import { createFilePanel } from "@/components/FilePanel";
import { withCellImageFiles } from "@/collab/cell-image/file-insert";
import { CellImagePanel } from "@/components/editor/CellImagePanel";
import { AiSessionProvider } from "@/components/ai/AiSession";
import { createNoteSizeGuard, createNoteSizePasteHandlers, formatNoteLimit } from "@/lib/note-size-guard";
import { CornerStack, useCornerStackBubbles, useCornerStackFit } from "@/components/CornerStack";
import { CommentsLazyBoundary } from "@/components/comments/CommentsLazyBoundary";
import { ReferencesLazyBoundary } from "@/components/references/ReferencesLazyBoundary";
import { ChatLazyBoundary } from "@/components/chat/ChatLazyBoundary";
import { ViewerCommentToolbar } from "@/components/comments/ViewerCommentToolbar";
import { useComments } from "@/lib/comments-context";
import { useReferences } from "@/lib/references-context";
import { useChatPanel } from "@/lib/chat-panel-context";
import { useVersions } from "@/lib/versions-context";
import { preloadableLazy } from "@/lib/preloadable-lazy";
import { notifyEditorEditable, registerEditor } from "@/lib/tour-bridge";
import { tourTarget } from "@/lib/tour-targets";
import { VERSIONS_ERROR_FRAME, VersionsLazyBoundary } from "@/components/versions/VersionsLazyBoundary";
import { FLOATING_PANEL_PREVIEW_MARGIN, useVersionsPanelWidth } from "@/components/versions/versions-panel-width";
import { useFloatingPanelDismiss, useNoteHeaderHeight } from "@/components/versions/floating-panel";
import { PHONE_EDIT_TOOLBAR_CLEARANCE_PX, SelectionAiController } from "@/components/ai/SelectionAiController";
import { EditSuggestionsLazy } from "@/components/ai-edits/EditSuggestionsLazy";
import { cornerStackFootprint } from "@/components/corner-stack-geometry";
import { PHONE_FAB_FOOTPRINT_PX } from "@/components/sidebar/PhoneListFabs";
import { MobileEditToolbar } from "@/components/editor/mobile/MobileEditToolbar";
import { MobileToolbarSpacer } from "@/components/editor/mobile/MobileToolbarSpacer";
import { KnotebookSideMenu, NotePathContext, SIDE_MENU_FLOATING_OPTIONS } from "@/components/editor/KnotebookSideMenu";
import { useDragActiveClass } from "@/components/editor/use-drag-active-class";
import { KnotebookTableCellButton, KnotebookTableHandle } from "@/components/editor/colors/KnotebookTableMenus";
import { HeadingAnchorButtons } from "@/components/editor/HeadingAnchorButtons";
import { KnowledgeLayerLazy } from "@/components/knowledge/KnowledgeLayerLazy";
import { KnowledgeControllerContext, useKnowledgeController } from "@/components/knowledge/controller";
import { KnowledgeFieldsProvider } from "@/components/knowledge/fields-context";
import { useKnowledgeEntries } from "@/components/knowledge/use-knowledge-entries";
import { MediaZoomProvider } from "@/components/media-zoom/MediaZoomProvider";
import { ImageZoomLayer } from "@/components/media-zoom/ImageZoomLayer";
import { NoteFileLayer } from "@/components/file-text/NoteFileLayer";
import { ColumnDividers } from "@/components/editor/ColumnDividers";
import { LinkLongPress } from "@/components/LinkLongPress";
import { NoteOutline } from "@/components/outline/NoteOutline";
import { OutlineMenuContext } from "@/components/outline/outline-menu-context";
import { focusBackTo } from "@/components/outline/OutlineSheet";
import { PhoneNoteOutline } from "@/components/outline/PhoneNoteOutline";
import { canPinOutline } from "@/components/outline/outline-layout";
import { useOutlinePinned, usePinMotionReady } from "@/components/outline/outline-pin";
import { useOutlineBox } from "@/components/outline/use-outline-box";
import { useOutlineHeadings } from "@/components/outline/use-outline-headings";

const VersionsPanel = preloadableLazy(() => import("@/components/versions/VersionsLazy").then((m) => m.VersionsPanel));
const CommentsPanel = preloadableLazy(() => import("@/components/comments/CommentsLazy").then((m) => m.CommentsPanel));
const ReferencesPanel = preloadableLazy(() => import("@/components/references/ReferencesLazy").then((m) => m.ReferencesPanel));
const ChatNotePanel = preloadableLazy(() => import("@/components/chat/ChatLazy").then((m) => m.ChatNotePanel));

export { collabUserColor };

const BLOCKED_TRANSFER_TOAST_KEYS: Record<BlockedTransferReason, string> = {
  dataUrl: "note.transferDataUrl",
  textRepresentation: "note.transferSaveFirst",
  unsupportedFile: "uploadBlock.unsupportedTransfer",
};

/** Must be `handleDOMEvents`, not `handlePaste`/`handleDrop`: BlockNote registers `handleDOMEvents.paste` that unconditionally preventDefaults and handles it, and ProseMirror consults `handlePaste`/`handleDrop` only inside the built-in editHandlers, after `handleDOMEvents` found no taker. So the latter never run on paste, nor on a drop carrying only `Files`. `someProp` checks directly passed editorProps before plugins, so this runs before BlockNote. Returns true = handled, BlockNote paste logic never runs; false = falls through, so ordinary text paste is unaffected. Image files with a text format beside them fall through narrowed to one side (`classifyMediaTransfer`'s `pasteFiles`/`pasteText`); if the event can't be narrowed they are blocked as before. `view` is typed `unknown` so tests can pass `null`. */
export function createMediaBlockingDOMEvents(translate: Translate): {
  paste: (view: unknown, event: ClipboardEvent) => boolean;
  drop: (view: unknown, event: DragEvent) => boolean;
} {
  const block = (event: ClipboardEvent | DragEvent, key: "clipboardData" | "dataTransfer", inEditorDrag = false): boolean => {
    const data = (event as unknown as Record<string, DataTransfer | null | undefined>)[key];
    let decision = classifyMediaTransfer(data, { uploadHtmlDataImages: key === "clipboardData" });
    // ProseMirror drops a drag inside the editor from `view.dragging`; narrowing to the files would upload a copy instead.
    if (decision === "pasteFiles" && inEditorDrag) return false;
    if (decision === "pasteFiles" || decision === "pasteText") {
      if (narrowTransfer(event, key, decision === "pasteFiles" ? "files" : "text")) return false;
      decision = "textRepresentation";
    }
    if (!decision) return false;
    event.preventDefault();
    toast({ title: translate(BLOCKED_TRANSFER_TOAST_KEYS[decision]) });
    return true;
  };
  return {
    paste: (_view, event) => block(event, "clipboardData"),
    drop: (view, event) => block(event, "dataTransfer", (view as { dragging?: unknown } | null)?.dragging != null),
  };
}

export interface NoteEditorOptionsInput {
  doc: Y.Doc;
  provider: Pick<HocuspocusProvider, "awareness">;
  user: { id: string; name: string };
  language: string;
  translate: Translate;
  /** Late-bound: this pure function runs before the editor exists, but `[[` detection reads it at typing time. */
  editorRef: EditorRef;
  noteId: string;
  siteLinks: SiteLinkEnvRef;
  /** Late-bound: the editor is not rebuilt when editable changes. Omitted = always send. */
  canSendCursor?: () => boolean;
  /** Late-bound (the limit loads after the editor is created); asked once per paste/drop after parsing and before insertion with the estimated growth in bytes; true = would exceed (already notified), insert rejected. Omitted = no check. */
  sizeGuard?: (incomingBytes: number) => boolean;
  /** Read at each upload (limits and room are fetched fresh); omitted = limits and room unknown, the server decides. */
  precheckCtx?: () => Promise<PrecheckCtx>;
  /** Late-bound; `null` or omitted = typing `#name` and pasting a line of tags are left as ordinary text. */
  hashTagHooks?: HashTagHooksRef;
}

/** Separate function so it can be tested without mounting BlockNote (jsdom lacks DOM/Range APIs). These options carry the contracts: image blocks get uploadFile while other media data URLs stay blocked, the collab fragment name, and the dictionary choice. */
export function buildNoteEditorOptions({
  doc,
  provider,
  user,
  language,
  translate,
  editorRef,
  noteId,
  siteLinks,
  canSendCursor,
  sizeGuard,
  precheckCtx,
  hashTagHooks,
}: NoteEditorOptionsInput) {
  const noHashTagHooks: HashTagHooksRef = { current: null };
  const imagesDropped = createImagesDroppedNotice(() => toast({ title: translate("note.transferImagesDropped") }));
  const sizeHandlers = createNoteSizePasteHandlers((bytes) => {
    const over = sizeGuard?.(bytes) ?? false;
    if (over) imagesDropped.rejected();
    return over;
  });
  return withCollaboration({
    ...buildCollabEditorBase({
      doc,
      // no cursor while read-only (`@/collab/cursor-gate`)
      awareness: provider.awareness ? gateLocalCursor(provider.awareness, canSendCursor ?? (() => true)) : undefined,
      language,
      user: { id: user.id, name: user.name, color: collabUserColor(user.id) },
    }),
    // `createUploadFile` never rejects (see its header); the queue finishes the upload in the background.
    uploadFile: createUploadFile({ noteId, translate, precheckCtx: precheckCtx ?? unknownPrecheckCtx }),
    // Render-side URL guard (issue #12): note content is a Yjs document, so any collaborator with editor permission can write block props directly, bypassing the UI Embed tab checks. BlockNote runs previews and "open/download" through `resolveFileUrl` (verified against @blocknote/core and react 0.52.1 dist), the one place that intercepts before every sink without rewriting block specs. It must allow relative URLs (the input-side absolute-http(s) rule would block every uploaded image): our own uploads are `/api/uploads/<id>` (rules in shared `note-schema-config.ts`, web base in `lib/media-url.ts`).
    resolveFileUrl: (url: string) => Promise.resolve(safeMediaUrl(url)),
    pasteHandler: createMarkdownPasteHandler(combinePasteHooks(createHashTagPasteHook(hashTagHooks ?? noHashTagHooks), createSiteLinkPasteHook(siteLinks)), {
      onImagesDropped: imagesDropped.dropped,
    }),
    // same criteria as `cellImageDrop` and `edgeDrop` in `handleDrop` below
    dropCursor: { hooks: { computeDropPosition: computeCellAwareDropPosition } },
    _tiptapOptions: {
      extensions: [
        createMarkdownLinkExtension({ editorRef, siteLinks }),
        createSiteLinkConvertExtension({ envRef: siteLinks }),
        createCodeBlockCaretExtension(),
        createCellImageKeymapExtension(),
        createMermaidFenceExtension(),
        createMathFenceExtension(),
        createFrameFenceExtension(),
        createColumnEdgeKeymapExtension({ editorRef }),
        createNodeSelectionEnterExtension({ editorRef }),
        createColumnsPasteExtension(),
        // Tiptap runs the plugins of later extensions first: this must see the drop point before the columns paste rule takes it.
        createCellImageLeaveExtension(),
        createKnowledgeIdExtension({ editorRef }),
        createKnowledgeEnterExtension({ editorRef }),
        createRedoShortcutExtension({ editorRef }),
        createKnowledgeDecorationExtension(),
        createAiOverlayExtension(),
        // Must be attached at build: plugins cannot be registered during the tour demo (`@/collab/tour-transaction-filter`).
        createTourTransactionFilterExtension(),
      ],
      editorProps: {
        // Only external HTML drops and raw `blocknote/html` pastes reach this before parsing; other pastes are marked, and their local images removed, in the paste handler.
        transformPastedHTML: (html) => markOrKeep(withoutLocalImages(html, document.baseURI, imagesDropped.dropped)),
        // Order matters: site-link drop, then gutter file drop redirect (a ⋮⋮ drag redirects before the drop point is recorded, a file after the media block), then record the drop point (the columns paste rule uses it), then media blocking, then image files for a table cell. Site-link drop: #352.
        handleDOMEvents: withSiteLinkDrop(
          siteLinks,
          editorRef,
          withGutterFileDrop(
            editorRef,
            withColumnsDropPoint(withCellImageFiles(editorRef, { noteId, translate, precheckCtx: precheckCtx ?? unknownPrecheckCtx }, createMediaBlockingDOMEvents(translate))),
          ),
        ),
        // Directly passed editorProps are consulted before plugins. Estimates growth after the slice is parsed and before insertion, rejecting over the limit; false continues to BlockNote and the columns paste rule.
        handlePaste: sizeHandlers.handlePaste,
        // Size check only when no handler took over (copy-drags, external drags; a move adds no content; #428, #429). The dragged block recorded at dragstart is always cleared afterwards; a ⋮⋮ drag is also recorded to refocus the editor after dragend (#430).
        handleDrop: (view, event, slice, moved) => {
          try {
            return (
              cellImageDrop(editorRef.current, view, event) ||
              edgeDrop(editorRef.current, view, event) ||
              emptyColumnDrop(editorRef.current, view, event, slice) ||
              blockMoveDrop(editorRef.current, view, event, slice, moved) ||
              separateCellImageDropUndo(editorRef.current, view) ||
              sizeHandlers.handleDrop(view, event, slice, moved)
            );
          } finally {
            endBlockDrop(view);
          }
        },
        // Not delegated to `SuggestionMenu` own multi-character detection: it compares `textBetween(from - 2, from) + text`, and `textBetween` returns fewer than 2 chars at block start, so it only works when the first `[` is the block first char (verified against @blocknote/core 0.52.1). Our handler runs first (directly passed editorProps before plugins).
        // Judge "after this input lands, are the characters before the caret `[[`", not the typed character (issue #98): ordinary typing is picked up by `readDOMChange` as "replace [from, to) with text", where `text` can be any length (fast typing merges to "[[", IME ends with e.g. "測試[[") and from may differ from to.
        handleTextInput: (view, from, to, text) => {
          // First, so `# ` still reaches BlockNote's heading shortcut (it is not a tag name) and only a real `#name ` is taken.
          if (hashTagHooks && handleHashTagInput(view, from, to, text, hashTagHooks)) return true;
          const sel = view.state.selection;
          // The deletions use parameter coordinates but `openSuggestionMenu` inserts at the current selection: they must be the same range (if they differ we would delete in one place and insert in another, corrupting the document), so guard explicitly (ProseMirror normally guarantees it).
          if (sel.from !== from || sel.to !== to) return false;

          const doc = view.state.doc;
          // `from >= 1` is insurance before `resolve(from - 1)`; the same-parent check documents that a `[` ending the previous block does not count (`textBetween` is already empty across blocks).
          let before = "";
          if (from >= 1) {
            const $prev = doc.resolve(from - 1),
              $cur = doc.resolve(from);
            if ($prev.parent === $cur.parent) before = doc.textBetween(from - 1, from);
          }
          if (!(before + text).endsWith("[[")) return false;

          // Return control to ProseMirror: returning true without opening the menu would swallow what the user just typed.
          const menu = editorRef.current?.getExtension(SuggestionMenu);
          if (!menu) return false;

          // How many of the two `[` come from `text`: if it ends with `[[` none in the document needs deleting.
          const fromText = text.endsWith("[[") ? 2 : 1;
          const keep = text.slice(0, text.length - fromText);
          const start = from - (2 - fromText);
          const tr = view.state.tr;
          if (from < to) tr.delete(from, to);
          if (start < from) tr.delete(start, from);
          // Returning true swallows the input, so the content before `[[` must be reinserted by us. `openSuggestionMenu` inserts `[[` at the selection, already mapped to `start` by the dispatch above (so dispatch first).
          if (keep) tr.insertText(keep, start);
          if (tr.docChanged) view.dispatch(tr);
          // `deleteTriggerCharacter: true` so `clearQuery` also deletes `[[`; omitted/false leaves `[[` behind.
          menu.openSuggestionMenu("[[", { deleteTriggerCharacter: true });
          return true; // swallow this input
        },
      },
    },
  });
}

/** Restoring the selection is not defensive: `editor.createLink` acts on the current selection, not the one at open time. */
export function insertLinkAtSavedSelection(
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote editor has three generic parameters; repo convention is any (as in wikilink/menu.ts)
  editor: any,
  savedSelection: { from: number; to: number } | null,
  { text, href }: { text: string; href: string },
): void {
  if (savedSelection) editor._tiptapEditor.commands.setTextSelection(savedSelection);
  editor.createLink(href, text);
}

export interface TagEntryHandle {
  open: (options?: TagEntryOptions) => void;
  /** Adds the names to this note as tags, then offers to undo. Absent = `#name` typing and pasting stay plain text. */
  applyHash?: (input: HashTagBatchInput) => void;
  currentTagNames?: () => readonly string[];
  /** Shown when pasted tags would take the note past its limit. */
  notifyOverLimit?: (max: number) => void;
}

/** Back to where the caret was, scrolled into view: the tag input sits at the top of the article, so opening it from the middle of a long note scrolled there. */
function focusCaret(editor: EditorRef["current"]): void {
  if (!editor) return;
  editor.focus();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote editor has three generic parameters; repo convention is any (as in wikilink/menu.ts)
  (editor as any)._tiptapEditor?.commands?.scrollIntoView?.();
}

/** `getSlashItems` must keep its identity across dialog open/close: a changing identity re-runs the `useLoadSuggestionMenuItems` effect (deps `[query, getItems]`) and the menu flashes its loading state. */
export function useLinkMenuState(
  editorRef: EditorRef,
  translate: Translate,
  tagEntryRef?: RefObject<TagEntryHandle | undefined>,
  knowledgeOpenRef?: RefObject<((blockId: string) => void) | undefined>,
) {
  // The phone menu has no shortcut column; crossing 640 reloads the menu once. Do not add `linkDialogOpen` to its deps or replace `openLinkDialog` with an inline arrow.
  const phone = useIsPhone();
  const [linkDialogOpen, setLinkDialogOpen] = useState(false);
  // Restore the saved selection explicitly rather than rely on it not having changed while the dialog took focus; a ref because it affects no output.
  const linkSelectionRef = useRef<{ from: number; to: number } | null>(null);
  const [linkPrefill, setLinkPrefill] = useState({ text: "", url: "" });

  const openLinkDialog = useCallback(() => {
    const currentEditor = editorRef.current;
    // eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote editor has three generic parameters; repo convention is any (as in wikilink/menu.ts)
    const sel = (currentEditor as any)?._tiptapEditor?.state?.selection;
    // Editing an existing link: apply range is the whole link and the text prefilled, so unchanged text only replaces the URL (a collapsed caret would insert the URL into the link).
    const link = linkAtSelection(currentEditor);
    const editingLink = link !== undefined;
    linkSelectionRef.current = editingLink ? { from: link.from, to: link.to } : sel ? { from: sel.from, to: sel.to } : null;
    setLinkPrefill(
      editingLink
        ? { text: link.text, url: link.href }
        : { text: currentEditor?.getSelectedText?.() ?? "", url: currentEditor?.getSelectedLinkUrl?.() ?? "" },
    );
    setLinkDialogOpen(true);
  }, [editorRef]);

  // `text` is never empty here (`LinkDialog` already falls back to `href`).
  const handleLinkInsert = useCallback(
    ({ text, href }: { text: string; href: string }) => {
      const currentEditor = editorRef.current;
      if (!currentEditor) return;
      // Equal to the selection: add only the link (retyping loses bold etc.); `LinkDialog` trims, so compare trimmed prefill.
      const prefilled = linkPrefill.text.trim();
      const keepText = prefilled !== "" && text === prefilled;
      insertLinkAtSavedSelection(currentEditor, linkSelectionRef.current, { text: keepText ? "" : text, href });
    },
    [editorRef, linkPrefill.text],
  );

  const getSlashItems = useCallback(
    (query: string) => {
      // Read per query, not a dependency: whether the viewer may tag can change while the menu is mounted, and a new identity would flash its loading state.
      const entry = tagEntryRef?.current;
      const items = buildSlashMenuItems(
        editorRef.current,
        translate,
        openLinkDialog,
        entry && (() => entry.open({ returnFocus: () => focusCaret(editorRef.current) })),
        knowledgeOpenRef?.current,
      );
      return Promise.resolve(filterSuggestionItems(phone ? withoutSlashBadges(items) : items, query));
    },
    [editorRef, tagEntryRef, knowledgeOpenRef, translate, openLinkDialog, phone],
  );

  return { linkDialogOpen, setLinkDialogOpen, openLinkDialog, linkPrefill, handleLinkInsert, getSlashItems };
}

export interface NoteEditorProps {
  doc: Y.Doc;
  provider: HocuspocusProvider;
  editable: boolean;
  /** This note, not the previous one, has had its first sync. */
  synced?: boolean;
  user: { id: string; name: string };
  noteId: string;
  /** A plain `ReactNode`: a new node each render does not rebuild the editor. */
  headerSlot?: ReactNode;
  /** At the start of the row under the header, which the bar of the suggestions shares. */
  belowHeaderSlot?: ReactNode;
  /** Sits in the article column above the editor, outside its contenteditable, so it never enters the shared document. A slot that renders nothing leaves no gap. */
  contentTopSlot?: ReactNode;
  /** Undefined when the viewer cannot change this note's tags: `/tag` is not listed then. */
  tagEntry?: TagEntryHandle;
  footerSlot?: ReactNode;
  mobileToolbar?: boolean;
  fabClearance?: boolean;
  /** The live editor is not unmounted (a `NoteEditorView` remount kills the y-prosemirror UndoManager subscription); a hidden container still receives remote updates. */
  previewSlot?: ReactNode;
  onScrollRoot?: (el: HTMLElement | null) => void;
  /** Caller must pass a stable identity; re-handed only when the editor changes. */
  onCursorScroller?: (scroller: CursorScroller | null) => void;
  notePath?: string;
  noteMaxBytes?: number;
  /** A new provider (the person's view of the space changed) is picked up without rebuilding the editor. */
  precheckCtx?: () => Promise<PrecheckCtx>;
  pageUndoShortcut?: boolean;
  /** The feature tour drives only one editor (its registry keeps the last one), so a second note on screen stays out of it. */
  tourEditor?: boolean;
}

function blockLine(block: HTMLElement): Element {
  return block.querySelector(":scope > .bn-block > .bn-block-content") ?? block;
}

/** Must forward `opts`: the upload 409 text uses `{{used}}`/`{{quota}}`; dropping them prints raw placeholders (unit stubs hide it). */
export function lateBoundTranslate(ref: { current: Translate }): Translate {
  return (key, opts) => ref.current(key, opts);
}

/** Separate from `NotePage` so page tests can mock it (BlockNote needs DOM APIs jsdom lacks). Mounted only once provider/doc are ready, so no null handling inside. */
export function NoteEditor({
  doc,
  provider,
  editable,
  synced = false,
  user,
  noteId,
  headerSlot,
  belowHeaderSlot,
  contentTopSlot,
  tagEntry,
  footerSlot,
  mobileToolbar = false,
  fabClearance = false,
  previewSlot,
  onScrollRoot,
  onCursorScroller,
  notePath,
  noteMaxBytes,
  precheckCtx,
  pageUndoShortcut = false,
  tourEditor = true,
}: NoteEditorProps) {
  const { t, i18n } = useTranslation();
  const [columnEl, setColumnEl] = useState<HTMLElement | null>(null);
  const [suggestionBarSlot, setSuggestionBarSlot] = useState<HTMLElement | null>(null);
  const columnElRef = useRef<HTMLElement | null>(null);
  columnElRef.current = columnEl;
  // While any drag runs, floating layers like ⋮⋮ must not take pointer events so the drop reaches the editor (`index.css`).
  useDragActiveClass(columnEl);
  const { resolvedTheme } = useTheme();
  const { panelOpen: versionsPanelOpen, enabled: versionsEnabled } = useVersions();
  const { panelOpen: commentsPanelOpen, enabled: commentsEnabled } = useComments();
  const { panelOpen: referencesPanelOpen, enabled: referencesEnabled } = useReferences();
  const chat = useChatPanel();
  const { panelOpen: chatPanelOpen, enabled: chatEnabled } = chat;
  // The panels share the right-hand slot, its width setting and its floating rules; at most one is open.
  const panelOpen = versionsPanelOpen || commentsPanelOpen || referencesPanelOpen || chatPanelOpen;
  useEffect(() => {
    if (!panelOpen) return;
    // A bubble switches to another panel: unloaded, the slot would stay empty while its chunk loads.
    if (versionsEnabled) VersionsPanel.preload();
    if (commentsEnabled) CommentsPanel.preload();
    if (referencesEnabled) ReferencesPanel.preload();
    if (chatEnabled) ChatNotePanel.preload();
  }, [panelOpen, versionsEnabled, commentsEnabled, referencesEnabled, chatEnabled]);
  const localPanelWidth = useVersionsPanelWidth();
  const panelHost = useSplitPanelHost();
  // Under a host the width is the host's, and the host element carries the CSS variable: a portaled panel is not under this row.
  const panelWidth = panelHost !== null ? { width: panelHost.width, onChange: panelHost.onWidthChange, style: undefined } : localPanelWidth;
  // floating panel (640-1279: the versions panel floats over the note): top edge leaves room for the header (`floating-panel.ts`)
  const rowRef = useRef<HTMLDivElement>(null);
  const headerSlotRef = useRef<HTMLDivElement>(null);
  useNoteHeaderHeight(rowRef, headerSlotRef);
  const cornerFit = useCornerStackFit(headerSlotRef);
  const cornerBubbles = useCornerStackBubbles(cornerFit).count;
  const { onKeyDown: onRowKeyDown } = useFloatingPanelDismiss();
  const [width] = useNoteWidth(noteId);
  const hasPreview = previewSlot !== undefined && previewSlot !== null;
  // Phone: the footer scrolls with the body; the toolbar blank space stays last.
  const phone = useIsPhone();
  const footerInScroll = phone && footerSlot !== undefined && footerSlot !== null;
  // Phone header is sticky: its height feeds `scroll-margin-top` and scroll-to calculations.
  useStickyTopVar(headerSlotRef, phone);

  const scrollRootRef = useRef<HTMLDivElement | null>(null);
  // Re-measure and re-subscribe when the container mounts; a ref does not re-render.
  const [scrollEl, setScrollEl] = useState<HTMLDivElement | null>(null);
  const setScrollRoot = useCallback(
    (el: HTMLDivElement | null) => {
      scrollRootRef.current = el;
      setScrollEl(el);
      onScrollRoot?.(el);
    },
    [onScrollRoot],
  );
  useTableScrollHint(scrollRootRef, phone);
  // Keep the reading position when crossing 640 (e.g. rotating). Anchor on the first visible block (its own line) so both layouts stop at the same paragraph; on phones measure the header directly (`--kb-sticky-top` not written yet).
  useTierScrollAnchor({
    containerRef: scrollRootRef,
    itemSelector: ".bn-block-outer",
    idAttr: "data-id",
    measure: blockLine,
    phoneTop: () => headerSlotRef.current?.getBoundingClientRect().height ?? 0,
  });
  const hasPreviewRef = useRef(hasPreview);
  hasPreviewRef.current = hasPreview;
  const onCursorScrollerRef = useRef(onCursorScroller);
  onCursorScrollerRef.current = onCursorScroller;
  // Written at render, not in an effect: when editable flips, BlockNoteView remounts the PM view during commit and the gate must already read the new value then.
  const editableRef = useRef(editable);
  editableRef.current = editable;

  // Closures fixed at creation read the latest `t` through a ref; rebuilding would break the y-prosemirror binding.
  const translateRef = useRef<Translate>(t);
  translateRef.current = t;

  // Limit and document are read through refs (closures are fixed at creation).
  const noteMaxBytesRef = useRef(noteMaxBytes);
  noteMaxBytesRef.current = noteMaxBytes;
  const precheckCtxRef = useRef(precheckCtx);
  precheckCtxRef.current = precheckCtx;
  const [readPrecheckCtx] = useState(() => () => (precheckCtxRef.current ?? unknownPrecheckCtx)());
  const docRef = useRef(doc);
  docRef.current = doc;
  const [sizeGuard] = useState(() =>
    createNoteSizeGuard(
      () => docRef.current,
      () => noteMaxBytesRef.current,
      limit => toast({ title: translateRef.current("note.sizeLimitBlocked", { size: formatNoteLimit(limit) }) }),
    ),
  );

  // Late-bound ref bridges `buildNoteEditorOptions`, which runs before the editor exists.
  const editorRef = useRef<EditorRef["current"]>(null);

  const tagEntryRef = useRef(tagEntry);
  tagEntryRef.current = tagEntry;
  const hashTagHooksRef = useRef<HashTagHooks | null>(null);
  hashTagHooksRef.current =
    tagEntry?.applyHash && tagEntry.currentTagNames
      ? {
          applyHash: (input) => tagEntryRef.current?.applyHash?.(input),
          currentTagNames: () => tagEntryRef.current?.currentTagNames?.() ?? [],
          undoBoundary: () => {
            const current = editorRef.current;
            if (current) collabUndoManager(current)?.stopCapturing();
          },
          notify: (_kind, { max }) => tagEntryRef.current?.notifyOverLimit?.(max),
          active: () => {
            const current = editorRef.current;
            const view = current?.prosemirrorView;
            return current && view ? { editor: current, view } : null;
          },
        }
      : null;

  // Refreshed each render; plugin and fallbacks read the ref at action time.
  const queryClient = useQueryClient();
  const siteLinksRef = useRef<SiteLinkEnvRef["current"]>(null);
  siteLinksRef.current = createSiteLinkEnv({
    origin: window.location.origin,
    getNotes: () => queryClient.getQueryData<NoteDto[]>(["notes"]),
    editorRef,
  });

  const editor = useCreateBlockNote(
    buildNoteEditorOptions({
      doc,
      provider,
      user,
      language: i18n.language,
      translate: lateBoundTranslate(translateRef),
      editorRef,
      noteId,
      siteLinks: siteLinksRef,
      canSendCursor: () => editableRef.current,
      sizeGuard,
      precheckCtx: readPrecheckCtx,
      hashTagHooks: hashTagHooksRef,
    }),
    // Language and noteId are not in deps: the dictionary is read once at creation, and a noteId change always changes `doc`/`provider` (`collab/useCollab.ts`), so a language switch applies after reload (rebuilding would remount the collab binding, not worth it).
    [doc, provider],
  );
  editorRef.current = editor;
  // Bound in the render that created the editor: after a note switch, `noteId` already names the next note for a few
  // renders while this editor still shows the previous one.
  const boundEditorRef = useRef<object | null>(null);
  if (boundEditorRef.current !== editor) {
    boundEditorRef.current = editor;
    bindUploadNote(editor, noteId);
  }
  // When a whole block is selected, a click on blank area becomes a caret so the outline disappears.
  const onScrollAreaMouseDown = useCallback(
    (e: MouseEvent<HTMLDivElement>) => {
      if (e.button !== 0 || e.shiftKey) return;
      const root = e.currentTarget;
      const target = e.target as HTMLElement;
      const blank =
        target === root ||
        target === columnElRef.current ||
        target.hasAttribute("data-article-flow") ||
        (!target.closest(".bn-block-outer") && (target.classList.contains("bn-container") || target.classList.contains("bn-editor") || target.classList.contains("bn-block-group")));
      if (!blank) return;
      // A press on the scrollbar also targets the scroll container.
      if (root.clientWidth > 0 && e.clientX - root.getBoundingClientRect().left >= root.clientWidth) return;
      const view = editor.prosemirrorView as unknown as BlankClickView | undefined;
      if (!view) return;
      const focus = editableRef.current;
      if (clearNodeSelectionAt(view, { x: e.clientX, y: e.clientY }, focus) && focus) e.preventDefault();
    },
    [editor],
  );
  // The live editor is hidden during version preview: an undo would change invisible content.
  usePageUndoShortcut(editor, pageUndoShortcut && !hasPreview);

  // Phones have their own entry. Outline is hidden during version preview (it maps only the live document) and when the floating version panel would cover it (768-1279). Layout is measured only when it may appear: a changed measurement re-renders this layer, once per frame while resizing.
  const outlineHeadings = useOutlineHeadings(editor);
  const panelFloats = usePanelFloats();
  const placementMode = usePanelPlacementMode();
  const outlineCompact = useIsOutlineCompact();
  const panelErrorFrame = placementMode === "docked" ? VERSIONS_ERROR_FRAME.panelDocked : VERSIONS_ERROR_FRAME.panel;
  const outlineCanShow = !outlineCompact && !hasPreview && !(panelOpen && panelFloats) && outlineHeadings.length > 0;
  const outlineBox = useOutlineBox(outlineCanShow ? scrollEl : null, outlineCanShow ? columnEl : null);
  const showOutline = outlineCanShow && outlineBox !== null;
  // Pinning preference is site-wide; it applies only with an outline, standard width and room for a 640 column (after subtracting the panel), else it falls back to the thin line without changing the preference; it re-pins automatically when conditions return.
  const [outlinePinPref, setOutlinePinPref] = useOutlinePinned();
  const outlinePinAvailable = width === "standard" && outlineBox !== null && canPinOutline(outlineBox.width);
  const outlinePinned = showOutline && outlinePinPref && outlinePinAvailable;
  const pinMotionReady = usePinMotionReady(showOutline);
  // Below 768: position bubble + bottom panel; ⋮ opens the same panel via context, so the provider wraps the whole card. 640-767 listens to the container (document does not scroll there); phones to the window. On phones the top edge is the pinned header bottom; at 640-767 the bubble floats in the anchor layer at the container top.
  const phoneOutline = outlineCompact && !hasPreview && outlineHeadings.length > 0;
  const containerTopEdge = useCallback(() => scrollEl?.getBoundingClientRect().top ?? 0, [scrollEl]);
  const [outlineSheetOpen, setOutlineSheetOpen] = useState(false);
  // Close the panel when it disappears so it does not pop up again when the condition returns.
  useEffect(() => {
    if (!phoneOutline) setOutlineSheetOpen(false);
  }, [phoneOutline]);
  // No trigger button, so without a target focus falls to body: when opened while editing (bubble tap) return to the editor (no scroll, selection unchanged); otherwise to the opener (⋮ or keyboard-opened bubble). Returning to the editor brings the edit toolbar back; a keyboard-opened bubble is still present (no countdown while the panel is open), a finger-tapped bubble never had focus so focus is left alone. Recorded at open because focus is in the panel and the toolbar is collapsed while open.
  const [outlineFocusReturn, setOutlineFocusReturn] = useState<{ editing: boolean; el: HTMLElement | null }>({ editing: false, el: null });
  const mobileToolbarRef = useRef(mobileToolbar);
  mobileToolbarRef.current = mobileToolbar;
  const openOutlineSheet = useCallback((returnFocusTo?: HTMLElement | null) => {
    setOutlineFocusReturn({ editing: mobileToolbarRef.current, el: returnFocusTo ?? null });
    setOutlineSheetOpen(true);
  }, []);
  const outlineMenu = useMemo(() => ({ available: phoneOutline, open: openOutlineSheet }), [phoneOutline, openOutlineSheet]);
  const outlineRestoreFocus = useMemo(
    () => (outlineFocusReturn.editing ? () => editor.prosemirrorView?.dom.focus({ preventScroll: true }) : focusBackTo(outlineFocusReturn.el)),
    [outlineFocusReturn, editor],
  );

  useEffect(() => {
    // Captured so cleanup reports to the same callback.
    const report = onCursorScrollerRef.current;
    report?.(createCursorScroller({ editor, getRoot: () => (hasPreviewRef.current ? null : scrollRootRef.current) }));
    return () => report?.(null);
  }, [editor]);

  useEffect(() => (tourEditor ? registerEditor(noteId, editor) : undefined), [tourEditor, noteId, editor]);
  const knowledge = useKnowledgeController();
  // `editable` flips remount the view and rebuild the plugin state without a change event.
  const knowledgeEntries = useKnowledgeEntries(editor, editable);
  // Notify once per editor instance when it first becomes editable (the registry dedups). Register first, then notify in the same commit; `editor.isEditable` is set by BlockNoteView ref callback earlier in commit.
  useEffect(() => {
    if (editable && tourEditor) notifyEditorEditable(noteId, editor);
  }, [noteId, editor, editable, tourEditor]);

  const { open: openKnowledgeSurface } = knowledge;
  const openKnowledge = useCallback(
    (blockId: string) => openKnowledgeSurface(blockId, "edit", editor.prosemirrorView?.dom ?? null),
    [openKnowledgeSurface, editor],
  );
  const knowledgeOpenRef = useRef<((blockId: string) => void) | undefined>(undefined);
  knowledgeOpenRef.current = editable ? openKnowledge : undefined;
  const { linkDialogOpen, setLinkDialogOpen, openLinkDialog, linkPrefill, handleLinkInsert, getSlashItems } = useLinkMenuState(editorRef, t, tagEntryRef, knowledgeOpenRef);

  const notes = useNotes().data;
  const { mutateAsync: createNote } = useCreateNote();

  // `getItems` is an effect dependency of `useLoadSuggestionMenuItems`: an inline arrow would re-run it on any re-render and flash the loading state; `useCallback` pins identity.
  const getItems = useCallback(
    (query: string) =>
      Promise.resolve(
        buildWikilinkMenuItems({
          query,
          notes: notes ?? [],
          createNote: (title) => createNote({ title }),
          editorRef,
          translate: (key) => t(key, { query }),
          toast,
        }),
      ),
    [notes, createNote, t],
  );


  const panelSlots = (
    <>
    {versionsPanelOpen && (
      // `display: contents` keeps the row container as positioning base; collapse and Esc checks recognise this node.
      <div data-versions-panel-slot="" className="contents">
        <VersionsLazyBoundary noteId={noteId} errorClassName={panelErrorFrame}>
          <VersionsPanel doc={doc} width={panelWidth.width} onWidthChange={panelWidth.onChange} />
        </VersionsLazyBoundary>
      </div>
    )}
    {commentsPanelOpen && (
      <div data-comments-panel-slot="" className="contents">
        <CommentsLazyBoundary noteId={noteId} errorClassName={panelErrorFrame}>
          <CommentsPanel doc={doc} width={panelWidth.width} onWidthChange={panelWidth.onChange} />
        </CommentsLazyBoundary>
      </div>
    )}
    {referencesPanelOpen && (
      <div data-references-panel-slot="" className="contents">
        <ReferencesLazyBoundary noteId={noteId} errorClassName={panelErrorFrame}>
          <ReferencesPanel width={panelWidth.width} onWidthChange={panelWidth.onChange} />
        </ReferencesLazyBoundary>
      </div>
    )}
    {chatPanelOpen && (
      <div data-chat-panel-slot="" className="contents">
        <ChatLazyBoundary resetKey={noteId} errorClassName={panelErrorFrame}>
          <ChatNotePanel
            noteId={noteId}
            noteTitle={chat.noteTitle}
            conversationId={chat.conversationId}
            onSelect={chat.select}
            onShowList={chat.showList}
            onClose={chat.close}
            width={panelWidth.width}
            onWidthChange={panelWidth.onChange}
          />
        </ChatLazyBoundary>
      </div>
    )}
    </>
  );
  // AI state is contained here; `useCreateBlockNote` and its deps stay untouched so no NotePage re-render can rebuild the editor.
  // Column width and padding come only from `ui/article-column.ts` (do not duplicate here). `NoteEditorView` gets `flex-1` because the wrapper `min-h-full` cannot pass a percentage height to its grandchild. `data-testid="note-editor"` stays on `NoteEditorView`/`BlockNoteView` (e2e and NoteEditor.layout.test.tsx). The version panel is the same node at 640-1279 (absolute) and 1280+ (third column) so crossing 1280 does not remount or lose list scroll.
  return (
    <OutlineMenuContext.Provider value={outlineMenu}>
    {/* Outside the AI session: it reads the settings itself, and inside it would only ever see the context default. */}
    <KnowledgeFieldsProvider noteId={noteId}>
    <AiSessionProvider editor={editor} noteId={noteId} editable={editable} sizeGuard={sizeGuard}>
      <div ref={rowRef} onKeyDown={onRowKeyDown} className="relative flex h-full min-h-0 min-w-0 flex-1 gap-3" style={panelWidth.style}>
        <div className={cn(
          cardSurface,
          "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden max-sm:rounded-none max-sm:border-0",
          // Phone: the document scrolls; the card does not clip (header sticky) and is at least `svh` high (unchanged as browser toolbars resize) so a short note still reaches the bottom; tapping below still focuses the end.
          "max-sm:min-h-svh max-sm:overflow-visible",
          // The floating toolbar brings its own bottom safe area; the container bottom sits above it so the toolbar top is 60px above (caret scroll boundary and AI box flip use it). With the keyboard closed the toolbar top is exactly 60px above the container bottom; with keyboard or palette open the gap is a few px larger, harmless.
          mobileToolbar && "max-sm:pb-[env(safe-area-inset-bottom)]",
          // With two notes on screen, the edge marks which one the panel beside them belongs to.
          panelHost !== null && panelOpen && "border-t-2 border-t-brand",
        )}>
          {/* phone: header slot owns the notch safe area and is pinned (opaque) */}
          <div ref={headerSlotRef} data-note-header-slot="" className="max-sm:sticky max-sm:top-0 max-sm:z-30 max-sm:bg-card max-sm:pt-[env(safe-area-inset-top)]">
            {headerSlot}
            <div ref={setSuggestionBarSlot} className="flex items-center border-border not-empty:border-b">
              {belowHeaderSlot}
            </div>
          </div>
          {showOutline && (
            <NoteOutline
              headings={outlineHeadings}
              scrollEl={scrollEl}
              box={outlineBox}
              bubbleShown={cornerBubbles > 0}
              bubbleCount={cornerBubbles}
              pinned={outlinePinned}
              pinAvailable={outlinePinAvailable}
              onPinnedChange={setOutlinePinPref}
            />
          )}
          {phoneOutline && (
            <PhoneNoteOutline
              headings={outlineHeadings}
              root={scrollEl}
              scrollTarget={phone ? window : scrollEl}
              topEdge={phone ? stickyTopInset : containerTopEdge}
              placement={phone ? "page" : "anchor"}
              inputRoot={columnEl}
              editToolbarHeight={phone && mobileToolbar ? PHONE_EDIT_TOOLBAR_CLEARANCE_PX : 0}
              // Non-phone: the bubbles CornerStack shows.
              bottomReserve={phone ? (fabClearance ? PHONE_FAB_FOOTPRINT_PX : 0) : cornerStackFootprint(cornerBubbles)}
              sheetOpen={outlineSheetOpen}
              onSheetOpenChange={setOutlineSheetOpen}
              onOpenSheet={openOutlineSheet}
              restoreFocus={outlineRestoreFocus}
            />
          )}
          {/* Phone: height grows from content (flex-basis auto, not `flex-1` 0%): a 0% basis with `min-h-full` overflows and the sticky header leaves with the card bottom. */}
          <div
            ref={setScrollRoot}
            onMouseDown={onScrollAreaMouseDown}
            className={cn("min-h-0 min-w-0 flex-1 overflow-y-auto overflow-x-clip max-sm:overflow-y-visible sm:[scrollbar-gutter:stable]", hasPreview ? "hidden" : "max-sm:flex max-sm:flex-auto max-sm:flex-col")}
          >
            {/* `relative` is load-bearing (#160): BlockNote table hover overlays use FloatingPortal into `editor.portalElement`; without a positioned ancestor (wrapper, scroll container or `.bn-container` all work) they size against `<html>` and grow a page scrollbar (extend buttons lack flip/shift). `overflow-x-clip` (#162) crops right-overflowing "add row" buttons: css-overflow-3 section 3.1 makes `clip` compute to `hidden` when the other axis is non-visible; `overflow-x:auto` already clips at the same box, so nothing new is clipped. Side +/⠿ handles overflow left and are clipped (`docs/known-limitations.md`, #115); the public page disables them via `!isEditable`. `scrollWidth` ignores `overflow-x`. We never call `scrollIntoView` and caret-follow is consumed by `.tableWrapper` first. Details in `14-table-hover.spec.ts`. */}
            {/* phone: wrapper at least as tall as the scroll container so a short note gets no extra scroll range */}
            <div data-article-flow="" className={footerInScroll || fabClearance ? "flex min-h-full flex-col max-sm:grow" : "contents"}>
            <div
              ref={setColumnEl}
              data-testid="article-column"
              className={cn(
                articleColumn(articleColumnState(width, outlinePinned), { pinMotion: pinMotionReady }),
                ARTICLE_COLUMN_PADDING,
                "relative flex flex-col py-6",
                footerInScroll || fabClearance ? "grow shrink-0" : "min-h-full",
              )}
            >
              {contentTopSlot !== undefined && contentTopSlot !== null && (
                <div data-note-content-top="" className={cn(ARTICLE_TEXT_INSET, "shrink-0 pb-2 empty:hidden")}>
                  {contentTopSlot}
                </div>
              )}
              {/* zoom covers only the article column */}
              <MediaZoomProvider>
                {/* The drag handle menu's knowledge item exists only for someone who can edit. */}
                <KnowledgeControllerContext.Provider value={editable ? knowledge : null}>
                {/* Around the live editor only: the preview slot (version preview) and the panels keep the default, which never runs. */}
                <FrameRunContext.Provider value="member">
                <NoteEditorView
                  editor={editor}
                  editable={editable}
                  theme={resolvedTheme}
                  noteId={noteId}
                  getItems={getItems}
                  getSlashItems={getSlashItems}
                  notePath={notePath}
                  precheckCtx={readPrecheckCtx}
                >
                  {/* sole owner of the formatting toolbar controller and AI box; NoteEditorView never touches AI context */}
                  <SelectionAiController />
                  <EditSuggestionsLazy noteId={noteId} enabled={editable && synced} barSlot={hasPreview ? null : suggestionBarSlot} scrollRoot={scrollEl} />
                  {!editable && <ViewerCommentToolbar />}
                </NoteEditorView>
                </FrameRunContext.Provider>
                </KnowledgeControllerContext.Provider>
                <HeadingAnchorButtons container={columnEl} />
                <KnowledgeLayerLazy container={columnEl} entries={knowledgeEntries} editable={editable} noteId={noteId} controller={knowledge} editor={editor} />
                <ImageZoomLayer container={columnEl} editable={editable} editor={editor} />
                {editable && <CellImagePanel editor={editor} noteId={noteId} precheckCtx={readPrecheckCtx} />}
              </MediaZoomProvider>
              {/* `editable` flips on the first sync and the view is rebuilt: a jump made before that is undone when the old view's DOM goes. */}
              <NoteFileLayer editor={editor} noteId={noteId} container={columnEl} pendingFor={synced ? noteId : undefined} editable={editable} />
              {/* nothing to resize when read-only */}
              {editable && <ColumnDividers container={columnEl} editor={editor} />}
              {mobileToolbar && !footerInScroll && <MobileToolbarSpacer />}
            </div>
            {/* footer before the toolbar blank space so it can scroll above the toolbar */}
            {footerInScroll && footerSlot}
            {mobileToolbar && footerInScroll && <MobileToolbarSpacer />}
            {/* 56 button + 16 offset + safe area + 8 gap */}
            {fabClearance && <div aria-hidden="true" data-fab-clearance="" className="h-[calc(5rem+env(safe-area-inset-bottom))] shrink-0" />}
            </div>
          </div>
          {hasPreview && (
            // At 640-1279 the panel floats: margin (not padding) so the preview scrollbar is not covered, and the preview width threshold measures the remaining width.
            <div
              data-testid="preview-slot"
              className={cn(
                "min-h-0 min-w-0 flex-1 overflow-y-auto",
                panelOpen && placementMode === "auto" && FLOATING_PANEL_PREVIEW_MARGIN,
              )}
            >
              {previewSlot}
            </div>
          )}
          {/* history bubble anchor */}
          <CornerStack scrollRef={scrollRootRef} fit={cornerFit} />
          {!footerInScroll && footerSlot}
        </div>
        {panelHost?.element ? createPortal(panelSlots, panelHost.element) : panelSlots}
        {mobileToolbar && <MobileEditToolbar editor={editor} onCreateLink={openLinkDialog} />}
      </div>
      {/* Open state lives here (`openLinkDialog` feeds `getSlashItems`). */}
      <LinkDialog
        editor={editor}
        open={linkDialogOpen}
        onOpenChange={setLinkDialogOpen}
        onSubmit={handleLinkInsert}
        initialText={linkPrefill.text}
        initialUrl={linkPrefill.url}
      />
    </AiSessionProvider>
    </KnowledgeFieldsProvider>
    </OutlineMenuContext.Provider>
  );
}

/** Different ids per menu: a just-closed menu lingers in the DOM and a shared id would highlight the old one in the tour. Module-level constants (identity is a `useMemo` dependency). Only adds attributes; never set `style`/`onMouseDownCapture` here. */
const WIKILINK_MENU_FLOATING_OPTIONS: Partial<FloatingUIOptions> = {
  elementProps: tourTarget("wikilinkMenu") as FloatingUIOptions["elementProps"],
};
const SLASH_MENU_FLOATING_OPTIONS: Partial<FloatingUIOptions> = {
  elementProps: tourTarget("slashMenu") as FloatingUIOptions["elementProps"],
};
const WIKILINK_MENU_PHONE_FLOATING_OPTIONS: Partial<FloatingUIOptions> = {
  ...PHONE_SLASH_MENU_FLOATING_OPTIONS,
  ...WIKILINK_MENU_FLOATING_OPTIONS,
};
const SLASH_MENU_PHONE_FLOATING_OPTIONS: Partial<FloatingUIOptions> = {
  ...PHONE_SLASH_MENU_FLOATING_OPTIONS,
  ...SLASH_MENU_FLOATING_OPTIONS,
};

export interface NoteEditorViewProps {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote editor has three generic parameters; repo convention is any (as in wikilink/menu.ts)
  editor: BlockNoteEditor<any, any, any>;
  editable: boolean;
  theme: "light" | "dark";
  noteId: string;
  getItems: (query: string) => Promise<DefaultReactSuggestionItem[]>;
  getSlashItems: (query: string) => Promise<DefaultReactSuggestionItem[]>;
  children?: ReactNode;
  notePath?: string;
  precheckCtx?: () => Promise<PrecheckCtx>;
}

/** Separate exported component so the `filePanel={false}` and `useMemo` identity contracts can be tested with a real editor (`NoteEditorView.test.tsx`). */
export function NoteEditorView({ editor, editable, theme, noteId, getItems, getSlashItems, children, notePath, precheckCtx }: NoteEditorViewProps) {
  const phone = useIsPhone();
  // If the block menu was open when narrowing to phone width, the controller unmounts but core's menu stays frozen: unfreeze it (state must exist first or core throws).
  useEffect(() => {
    if (!phone) return;
    const sideMenu = editor.getExtension(SideMenuExtension);
    if (sideMenu?.store.state?.show) sideMenu.unfreezeMenu();
  }, [phone, editor]);
  // `createFilePanel(noteId)` returns a new component type: pin with `useMemo` or `FilePanelController` remounts it; the
  // pre-check getter goes through a ref so a new one doesn't rebuild it.
  const precheckCtxRef = useRef(precheckCtx);
  precheckCtxRef.current = precheckCtx;
  const filePanel = useMemo(() => createFilePanel(noteId, () => (precheckCtxRef.current ?? unknownPrecheckCtx)()), [noteId]);

  // y-prosemirror undo plugin destroys the UndoManager when the PM view is destroyed, and `editable` flipping remounts the view: without this Ctrl+Z dies after editable goes false to true (#97, see `@/collab/undo`). Lives here because this component holds `<BlockNoteView>`.
  useCollabUndoLifeline(editor);

  return (
    <NotePathContext.Provider value={notePath ?? null}>
      <BlockNoteView
        editor={editor}
        editable={editable}
        theme={theme}
        data-testid="note-editor"
        // Phone: column height grows from content (`flex-auto`); `flex-1` 0% + `min-h-full` overflows. className also lands on BlockNote portal root, whose `min-h-full` would add a blank section on phones, hence zeroed.
        className="min-h-full flex-1 max-sm:min-h-0 max-sm:flex-auto"
        // false: otherwise two file panel controllers stack (ours replaces it; see `components/FilePanel.tsx`)
        filePanel={false}
        // false is required: `SelectionAiController` owns the formatting toolbar and suppresses it while the AI box is open; a default one would escape that.
        formattingToolbar={false}
        // false: otherwise two slash menus stack
        slashMenu={false}
        // false: our side menu adds "Copy section link" (#269)
        sideMenu={false}
        // false: our table handles add custom colours
        tableHandles={false}
        // false: ours applies phone floating options so it does not cover the toolbar
        emojiPicker={false}
      >
        <SuggestionMenuController
          triggerCharacter="[["
          getItems={getItems}
          floatingUIOptions={phone ? WIKILINK_MENU_PHONE_FLOATING_OPTIONS : WIKILINK_MENU_FLOATING_OPTIONS}
        />
        <GridSuggestionMenuController
          triggerCharacter=":"
          columns={10}
          minQueryLength={2}
          floatingUIOptions={phone ? PHONE_SLASH_MENU_FLOATING_OPTIONS : undefined}
        />
        <SuggestionMenuController
          triggerCharacter="/"
          getItems={getSlashItems}
          floatingUIOptions={phone ? SLASH_MENU_PHONE_FLOATING_OPTIONS : SLASH_MENU_FLOATING_OPTIONS}
        />
        {/* no block handle below 640: a touch tap would flash it */}
        {!phone && <SideMenuController sideMenu={KnotebookSideMenu} floatingUIOptions={SIDE_MENU_FLOATING_OPTIONS} />}
        <TableHandlesController tableHandle={KnotebookTableHandle} tableCellHandle={KnotebookTableCellButton} />
        <FilePanelController filePanel={filePanel} />
        {/* touch long-press on a link opens the link toolbar */}
        <LinkLongPress />
        {children}
      </BlockNoteView>
    </NotePathContext.Provider>
  );
}
