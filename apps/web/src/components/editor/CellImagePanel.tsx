import "@/i18n/upload-block-strings";
import "@/i18n/note-content-strings";
import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type ChangeEvent, type KeyboardEvent } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { autoUpdate, flip, offset, shift, useFloating } from "@floating-ui/react";
import type { BlockNoteEditor } from "@blocknote/core";
import { INLINE_IMAGE_DEFAULT_WIDTH, relativizeSiteUploads } from "@knotebook/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import { asUndoStep } from "@/collab/columns/undo-step";
import { placeAndUpload } from "@/collab/cell-image/file-insert";
import { insertInlineImages } from "@/collab/cell-image/insert";
import {
  caretAnchor,
  cellImagePanelState,
  closeCellImagePanel,
  useCellImagePanel,
  type CellImageAnchor,
} from "@/collab/cell-image/panel-store";
import { isAllowedEmbedUrl } from "@/lib/media-url";
import type { PrecheckCtx } from "@/uploads/precheck";

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote's three generic parameters (repo convention)
type AnyEditor = BlockNoteEditor<any, any, any>;

interface CellImagePanelProps {
  editor: AnyEditor;
  noteId: string;
  precheckCtx: () => Promise<PrecheckCtx>;
}

// The tracked position follows other people's edits. It can throw once the table is deleted (a deletion from another client does);
// a position that survives but is no longer in a cell is refused by `insertInlineImages`.
function trackedPos(position: () => number): number | null {
  try {
    return position();
  } catch {
    return null;
  }
}

// Same rule as the agent write path: a copied address of this site's own upload is stored as `/api/uploads/<id>`.
function storedUrl(url: string): string {
  return relativizeSiteUploads([{ props: { url } }], new URL(document.baseURI).origin)[0]!.props.url;
}

const openIds = new WeakMap<object, number>();
let lastOpenId = 0;
function openId(state: object): number {
  let id = openIds.get(state);
  if (id === undefined) openIds.set(state, (id = ++lastOpenId));
  return id;
}

export function CellImagePanel({ editor, noteId, precheckCtx }: CellImagePanelProps) {
  const panel = useCellImagePanel();
  useEffect(
    () => () => {
      const current = cellImagePanelState();
      if (current.open && current.editor === editor) closeCellImagePanel();
    },
    [editor],
  );
  if (!panel.open || panel.editor !== editor) return null;
  return (
    <OpenCellImagePanel
      key={openId(panel)}
      editor={editor}
      noteId={noteId}
      precheckCtx={precheckCtx}
      position={panel.position}
      anchor={panel.anchor}
    />
  );
}

function OpenCellImagePanel({
  editor,
  noteId,
  precheckCtx,
  position,
  anchor,
}: CellImagePanelProps & { position: () => number; anchor: CellImageAnchor }) {
  const { t } = useTranslation();
  const [tab, setTab] = useState<"upload" | "embed">("upload");
  const [url, setUrl] = useState("");
  const [error, setError] = useState<string | null>(null);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const inputRef = useRef<HTMLInputElement | null>(null);

  // Read on every layout pass, so the panel stays at the caret while the page scrolls.
  const reference = useMemo(
    () => ({
      getBoundingClientRect: () => {
        const pos = trackedPos(position);
        const at = pos === null ? anchor : caretAnchor(editor, pos);
        return new DOMRect(at.left, at.top, 0, at.bottom - at.top);
      },
      contextElement: editor.domElement ?? undefined,
    }),
    [editor, position, anchor],
  );
  const { refs, floatingStyles } = useFloating({
    open: true,
    placement: "bottom-start",
    strategy: "fixed",
    whileElementsMounted: autoUpdate,
    middleware: [offset(4), flip({ padding: 8 }), shift({ padding: 8 })],
  });
  useLayoutEffect(() => {
    refs.setPositionReference(reference);
  }, [refs, reference]);
  const setRoot = useCallback(
    (el: HTMLDivElement | null) => {
      rootRef.current = el;
      refs.setFloating(el);
    },
    [refs],
  );

  useEffect(() => {
    inputRef.current?.focus();
  }, [tab]);

  useEffect(() => {
    const onPointerDown = (event: Event) => {
      if (event.target instanceof Node && rootRef.current?.contains(event.target)) return;
      closeCellImagePanel();
    };
    document.addEventListener("pointerdown", onPointerDown, true);
    return () => document.removeEventListener("pointerdown", onPointerDown, true);
  }, []);

  const finish = useCallback(
    (inserted: boolean) => {
      closeCellImagePanel();
      if (!inserted) toast({ title: t("cellImage.positionGone") });
      editor.focus();
    },
    [editor, t],
  );

  const onFile = useCallback(
    (event: ChangeEvent<HTMLInputElement>) => {
      const file = event.target.files?.[0];
      // Cleared so picking the same file again after a refusal fires `onChange`.
      event.target.value = "";
      if (!file) return;
      // `accept` is only a hint to the file chooser.
      if (!file.type.startsWith("image/")) {
        setError(t("errors.upload_not_image"));
        return;
      }
      const pos = trackedPos(position);
      const deps = { noteId, translate: t, precheckCtx };
      finish(pos !== null && placeAndUpload(editor, deps, pos, editor.prosemirrorState.doc.resolve(pos), [file]));
    },
    [editor, position, noteId, precheckCtx, t, finish],
  );

  const submitUrl = useCallback(() => {
    const trimmed = url.trim();
    if (!trimmed) return;
    // Absolute http(s) only, which is narrower than the write path's isSafeMediaUrl, so the stored address always passes it.
    if (!isAllowedEmbedUrl(trimmed)) {
      setError(t("note.filePanel.embed.invalidUrl"));
      return;
    }
    const pos = trackedPos(position);
    const item = { url: storedUrl(trimmed), name: "", width: INLINE_IMAGE_DEFAULT_WIDTH };
    finish(pos !== null && asUndoStep(editor, () => insertInlineImages(editor, pos, [item])));
  }, [editor, position, url, t, finish]);

  const onKeyDown = useCallback(
    (event: KeyboardEvent<HTMLDivElement>) => {
      // `isComposing`: the key belongs to an IME candidate.
      if (event.nativeEvent.isComposing) return;
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        closeCellImagePanel();
        editor.focus();
      } else if (event.key === "Enter" && event.target === inputRef.current && tab === "embed") {
        event.preventDefault();
        submitUrl();
      }
    },
    [editor, tab, submitUrl],
  );

  const tabClass = (active: boolean) =>
    `flex-1 px-3 py-1.5 text-xs font-medium transition-colors ${
      active ? "border-b-2 border-primary text-foreground" : "text-muted-foreground hover:text-foreground"
    }`;
  const selectTab = (next: "upload" | "embed") => {
    setTab(next);
    setError(null);
  };

  return createPortal(
    <div
      ref={setRoot}
      role="dialog"
      aria-label={t("cellImage.panelLabel")}
      // NotePage counts focus in here as editing, so the phone editing toolbar stays.
      data-cell-image-panel=""
      style={floatingStyles}
      onKeyDown={onKeyDown}
      className="z-50 w-72 overflow-hidden rounded-md border border-border bg-popover text-popover-foreground shadow-md"
    >
      <div className="flex border-b border-border" role="tablist">
        <button type="button" role="tab" aria-selected={tab === "upload"} className={tabClass(tab === "upload")} onClick={() => selectTab("upload")}>
          {t("note.filePanel.upload.tabLabel")}
        </button>
        <button type="button" role="tab" aria-selected={tab === "embed"} className={tabClass(tab === "embed")} onClick={() => selectTab("embed")}>
          {t("note.filePanel.embed.tabLabel")}
        </button>
      </div>
      {tab === "upload" ? (
        <div key="upload" className="space-y-2 p-3">
          <label htmlFor="cell-image-panel-file" className="block text-xs font-medium text-muted-foreground">
            {t("note.filePanel.upload.inputLabel")}
          </label>
          <Input ref={inputRef} id="cell-image-panel-file" type="file" accept="image/*" onChange={onFile} />
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
        </div>
      ) : (
        <div key="embed" className="space-y-2 p-3">
          <label htmlFor="cell-image-panel-url" className="block text-xs font-medium text-muted-foreground">
            {t("note.filePanel.embed.urlLabel")}
          </label>
          <Input
            ref={inputRef}
            id="cell-image-panel-url"
            type="url"
            placeholder={t("note.filePanel.embed.urlPlaceholder")}
            value={url}
            onChange={(event) => {
              setUrl(event.target.value);
              if (error) setError(null);
            }}
          />
          {error && (
            <p role="alert" className="text-xs text-destructive">
              {error}
            </p>
          )}
          <Button type="button" variant="brandDeep" onClick={submitUrl} disabled={url.trim().length === 0}>
            {t("note.filePanel.embed.embedButton")}
          </Button>
        </div>
      )}
    </div>,
    document.body,
  );
}
