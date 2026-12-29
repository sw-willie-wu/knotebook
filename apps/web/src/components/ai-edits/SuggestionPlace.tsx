import { lazy, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { createPortal } from "react-dom";
import { useTranslation } from "react-i18next";
import { useBlockNoteEditor } from "@blocknote/react";
import type { EditSuggestionDto } from "@knotebook/shared";
import { buildPreview, type AiPreview } from "@/ai/preview";
import { ResultButtons } from "@/components/ai/ResultButtons";
import { useAiOverlayHost } from "@/components/ai/use-ai-overlay-host";
import { Button } from "@/components/ui/button";
import { LoaderCircle } from "@/components/ui/icons-extra";
import { VersionsLazyBoundary } from "@/components/versions/VersionsLazyBoundary";
import "@/i18n/note-page-strings";
import { useIsPhone } from "@/lib/layout-tiers";
import { cn } from "@/lib/utils";
import { overlayTarget } from "./suggestion-places";

// Load only this way: a static import moves DiffEditor and the diff package into this chunk.
const SelectionAiPreview = lazy(() => import("@/components/versions/VersionsLazy").then((m) => ({ default: m.SelectionAiPreview })));

export const PLACE_HOST_CLASS = "kb-ai-edit-host";

export interface SuggestionPlaceProps {
  noteId: string;
  suggestion: EditSuggestionDto;
  /** False while the note's text differs from what the suggestion was made for: nothing is drawn. */
  shown: boolean;
  /** 1-based among the places shown. */
  position: number;
  total: number;
  highlighted: boolean;
  busy: boolean;
  /** What has arrived of the new text; undefined when it isn't being generated again. */
  draft: string | undefined;
  onApply: (id: string) => void;
  onDrop: (id: string) => void;
  onRegenerate: (id: string) => void;
  onStop: (id: string) => void;
  onHost: (id: string, host: HTMLElement | null) => void;
  /** Whether its preview is on screen: what hasn't been seen can't be applied. */
  onReady: (id: string, ready: boolean) => void;
}

export function SuggestionPlace({ noteId, suggestion, shown, position, total, highlighted, busy, draft, onApply, onDrop, onRegenerate, onStop, onHost, onReady }: SuggestionPlaceProps) {
  const { t } = useTranslation();
  const editor = useBlockNoteEditor();
  const size = useIsPhone() ? "phone" : "desktop";
  const { id } = suggestion;
  const regenerating = draft !== undefined;
  const visible = shown || regenerating;
  // Looked up again when it is shown again: an empty note's only block can have been replaced meanwhile.
  const target = useMemo(() => (visible ? overlayTarget(editor, suggestion) : null), [editor, suggestion, visible]);
  const host = useAiOverlayHost(target?.blockIds ?? [], target !== null && target.blockIds.length > 0, {
    fade: target?.fade,
    before: target?.before,
    className: PLACE_HOST_CLASS,
    label: t("editSuggestions.region", { n: position, total }),
    role: "region",
  });
  const preview = useMemo(
    () => (shown ? buildPreview(editor, suggestion.baseIds, suggestion.blocks as AiPreview["after"], false) : null),
    [editor, suggestion, shown],
  );
  const [readyFor, setReadyFor] = useState<AiPreview | null>(null);
  const ready = preview !== null && readyFor === preview;

  useEffect(() => {
    onReady(id, ready);
    return () => onReady(id, false);
  }, [id, ready, onReady]);
  useEffect(() => {
    if (host === null) return;
    host.tabIndex = -1;
    onHost(id, host);
    return () => onHost(id, null);
  }, [id, host, onHost]);

  // The button pressed goes away with the change of state, and the focus with it.
  const stopRef = useRef<HTMLButtonElement | null>(null);
  const moveFocus = useRef(false);
  const startAgain = useCallback(() => {
    moveFocus.current = host?.contains(document.activeElement) ?? false;
    onRegenerate(id);
  }, [host, id, onRegenerate]);
  useLayoutEffect(() => {
    if (!moveFocus.current) return;
    if (regenerating) stopRef.current?.focus({ preventScroll: true });
    else {
      moveFocus.current = false;
      if (document.activeElement === document.body) host?.focus({ preventScroll: true });
    }
  }, [regenerating, host]);

  if (host === null) return null;
  const frame = cn("overflow-hidden rounded-lg border border-border bg-popover", (highlighted || regenerating) && "border-brand");
  return createPortal(
    regenerating ? (
      <>
        {/* `div`s throughout: the editor's own styles set the size of every `p` inside it. */}
        <div data-frame="" className={cn(frame, "px-3 py-2")}>
          <div role="status" className="flex items-center gap-2 text-xs text-muted-foreground">
            <LoaderCircle aria-hidden="true" className="h-4 w-4 motion-safe:animate-spin" />
            {t("editSuggestions.regenerating")}
          </div>
          {draft !== "" && (
            <div className="mt-1 whitespace-pre-wrap break-words">
              {draft}
              <span aria-hidden="true" className="ml-0.5 inline-block h-[1.1em] w-0.5 bg-brand align-text-bottom" />
            </div>
          )}
        </div>
        <div className="mt-1 flex justify-end rounded-md border border-border bg-popover px-3 py-2 shadow-md">
          <Button ref={stopRef} type="button" variant="outline" size="sm" onClick={() => onStop(id)}>
            {t("editSuggestions.stop")}
          </Button>
        </div>
      </>
    ) : (
      <>
        <div data-frame="" className={cn(frame, "kb-ai-preview")}>
          {preview !== null && (
            <VersionsLazyBoundary
              noteId={noteId}
              fallback={<div className="px-3 py-2 text-xs text-muted-foreground">{t("ai.box.loadingPreview")}</div>}
              crashMessageKey="ai.box.previewCrash"
              errorClassName="px-3 py-2"
            >
              <SelectionAiPreview preview={preview} onReady={setReadyFor} />
            </VersionsLazyBoundary>
          )}
        </div>
        {suggestion.leftOut > 0 && <div className="mt-1 text-xs text-muted-foreground">{t("ai.box.leftOut", { count: suggestion.leftOut })}</div>}
        <div className="mt-1.5">
          <ResultButtons size={size} busy={busy} applyDisabled={!ready} onApply={() => onApply(id)} onDiscard={() => onDrop(id)} onRegenerate={startAgain} />
        </div>
      </>
    ),
    host,
  );
}
