import "@/i18n/frame-strings";
import { useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { FRAME_HEIGHT_MAX, FRAME_HEIGHT_MIN, FRAME_HTML_MAX_BYTES, clampFrameHeight, frameHtmlBytes, frameHtmlTooLarge } from "@knotebook/shared";
import { BlockCopyButton } from "@/components/block-copy/BlockCopyButton";
import { useIsPhone } from "@/lib/layout-tiers";
import { formatNoteLimit } from "@/lib/note-size-guard";
import { hasExecutableContent, mountSandboxFrame, type SandboxFrameState } from "@/lib/sandbox-frame";
import { MERMAID_ROOT_MARGIN, scrollRootOf } from "@/lib/scroll-root";
import { cn } from "@/lib/utils";

export type FrameViewState = "empty" | "tooLarge" | "pending" | "static" | "hostFailed" | "stopped" | "editing";

export const FRAME_RESIZE_STEP = 16;

const SIZE_COUNT_FROM_BYTES = FRAME_HTML_MAX_BYTES * 0.8;

export interface FrameViewProps {
  /** The block's `html` prop; a collaborator's client can write any value, and anything but a string is empty. */
  html: unknown;
  height: unknown;
  editable: boolean;
  /** Called only with a changed source within the size cap. */
  onChange(html: string): void;
  /** Called once per drag or key press, only with a changed height. */
  onResize(height: number): void;
  initiallyEditing?: boolean;
  onClose?: (viaEscape: boolean) => void;
}

// Rounded up, so a source over the cap never reads as exactly the limit (131,073 bytes is 128.1 KB, not 128.0 KB).
function formatOverCapSize(bytes: number): string {
  const kb = bytes / 1024;
  if (kb >= 1024 || Number.isInteger(kb)) return formatNoteLimit(bytes);
  return `${(Math.ceil(kb * 10) / 10).toFixed(1)} KB`;
}

function hasIntersectionObserver(): boolean {
  return typeof IntersectionObserver !== "undefined";
}

/**
 * The page never parses the source: it goes to `mountSandboxFrame` and to a textarea as text, nothing else. A frame is
 * mounted once per source, title and "Show again"; a height change or a re-render keeps the mounted frame.
 */
export function FrameView({ html, height, editable, onChange, onResize, initiallyEditing = false, onClose }: FrameViewProps): JSX.Element {
  const { t } = useTranslation();
  const source = typeof html === "string" ? html : "";
  const storedHeight = clampFrameHeight(height);
  const empty = source.trim() === "";
  const tooLarge = frameHtmlTooLarge(source);
  const executable = useMemo(() => !tooLarge && hasExecutableContent(source), [source, tooLarge]);
  const title = t(executable ? "note.frame.frameTitleNoRun" : "note.frame.frameTitle");

  const [editing, setEditing] = useState(initiallyEditing && editable);
  const [draft, setDraft] = useState(source);
  // The source when the editor opened: a peer's change that arrives while it is open must not count as the user's edit.
  const openedWith = useRef(source);

  const rootRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  // Without IntersectionObserver everything counts as near: better to show all than none.
  const [near, setNear] = useState(() => !hasIntersectionObserver());
  const [generation, setGeneration] = useState(0);
  const [reported, setReported] = useState<{ key: string; state: SandboxFrameState } | null>(null);
  const [dragHeight, setDragHeight] = useState<number | null>(null);
  const drag = useRef<{ pointerId: number; startY: number; startHeight: number; latest: number } | null>(null);

  // Once near, a frame is kept while scrolled away: it keeps its animation and whatever the reader did in it.
  const phone = useIsPhone();
  useEffect(() => {
    const el = rootRef.current;
    if (near || el === null || !hasIntersectionObserver()) return;
    const observer = new IntersectionObserver(
      (entries) => {
        if (entries.some((entry) => entry.isIntersecting)) setNear(true);
      },
      { root: scrollRootOf(el), rootMargin: MERMAID_ROOT_MARGIN },
    );
    observer.observe(el);
    return () => observer.disconnect();
  }, [near, phone]);

  const showFrame = !editing && !empty && !tooLarge && near;
  const mountKey = showFrame ? `${generation}\n${title}\n${source}` : null;
  const frameState: SandboxFrameState = reported !== null && reported.key === mountKey ? reported.state : "loading";

  // A layout effect, so the "loading" the module reports synchronously replaces a previous mount's state before paint.
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (mountKey === null || host === null) return;
    const handle = mountSandboxFrame(host, {
      html: source,
      mode: "static",
      title,
      onState: (state) => setReported({ key: mountKey, state }),
    });
    return () => handle.destroy();
  }, [mountKey, source, title]);

  const state: FrameViewState = editing
    ? "editing"
    : empty
      ? "empty"
      : tooLarge
        ? "tooLarge"
        : !near || frameState === "loading"
          ? "pending"
          : frameState === "shown"
            ? "static"
            : frameState === "stopped"
              ? "stopped"
              : "hostFailed";

  const startEditing = (): void => {
    setDraft(source);
    openedWith.current = source;
    setEditing(true);
  };

  const draftTooLarge = editing && editable && frameHtmlTooLarge(draft);

  const commit = (viaEscape = false): void => {
    if (editable && draft !== openedWith.current) {
      // The textarea stays open so nothing typed is lost; the message under it says why.
      if (frameHtmlTooLarge(draft)) return;
      onChange(draft);
    }
    setEditing(false);
    onClose?.(viaEscape);
  };

  const handleTextareaKeyDown = (event: KeyboardEvent<HTMLTextAreaElement>): void => {
    // The Esc that ends an input method composition belongs to the input method.
    if (event.key === "Escape" && !event.nativeEvent.isComposing) {
      event.preventDefault();
      event.stopPropagation();
      commit(true);
    }
  };

  const endDrag = (): void => {
    const current = drag.current;
    if (current === null) return; // a lostpointercapture still arrives after pointerup
    drag.current = null;
    setDragHeight(null);
    if (current.latest !== storedHeight) onResize(current.latest);
  };

  const handlePointerDown = (event: PointerEvent<HTMLDivElement>): void => {
    if (event.button !== 0) return;
    // Cancelling pointerdown suppresses the compatibility mousedown, which ProseMirror would take as a node selection.
    event.preventDefault();
    event.currentTarget.setPointerCapture(event.pointerId);
    drag.current = { pointerId: event.pointerId, startY: event.clientY, startHeight: storedHeight, latest: storedHeight };
    setDragHeight(storedHeight);
  };

  const handlePointerMove = (event: PointerEvent<HTMLDivElement>): void => {
    const current = drag.current;
    if (current === null || event.pointerId !== current.pointerId) return;
    current.latest = clampFrameHeight(current.startHeight + event.clientY - current.startY);
    setDragHeight(current.latest);
  };

  const handleResizeKeyDown = (event: KeyboardEvent<HTMLDivElement>): void => {
    const delta = event.key === "ArrowUp" ? FRAME_RESIZE_STEP : event.key === "ArrowDown" ? -FRAME_RESIZE_STEP : 0;
    if (delta === 0) return;
    event.preventDefault();
    const next = clampFrameHeight(storedHeight + delta);
    if (next !== storedHeight) onResize(next);
  };

  const shownHeight = dragHeight ?? storedHeight;
  const limit = formatNoteLimit(FRAME_HTML_MAX_BYTES);
  const draftBytes = editing ? frameHtmlBytes(draft) : 0;
  const announcement = state === "stopped" ? t("note.frame.navigated") : state === "hostFailed" ? t("note.frame.hostFailed") : "";

  const notice = (text: string) => (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background p-4 text-center text-sm text-muted-foreground">
      <p>{text}</p>
      {state === "stopped" || state === "hostFailed" ? (
        <button type="button" className="rounded-sm border border-input px-2 py-1 text-xs text-foreground hover:bg-muted" onClick={() => setGeneration((g) => g + 1)}>
          {t("note.frame.showAgain")}
        </button>
      ) : null}
    </div>
  );

  const body = (() => {
    if (editing) {
      return (
        <div className="p-2">
          <textarea
            aria-label={t("note.frame.sourceLabel")}
            value={draft}
            autoFocus
            readOnly={!editable}
            spellCheck={false}
            rows={Math.min(24, Math.max(4, draft.split("\n").length + 1))}
            onChange={(event) => setDraft(event.target.value)}
            onBlur={() => commit()}
            onKeyDown={handleTextareaKeyDown}
            className="w-full resize-y rounded-md border border-input bg-muted/40 p-3 font-mono text-sm pointer-coarse:text-base outline-none focus-visible:ring-2 focus-visible:ring-ring"
          />
          <div className="mt-1 flex flex-wrap items-baseline justify-between gap-x-3 text-xs text-muted-foreground">
            {draftTooLarge ? (
              <p role="alert" className="text-destructive">
                {t("note.frame.tooLargeEdit", { limit, size: formatOverCapSize(draftBytes) })}
              </p>
            ) : editable && draftBytes > SIZE_COUNT_FROM_BYTES ? (
              <p>{t("note.frame.sizeCount", { limit, size: formatNoteLimit(draftBytes) })}</p>
            ) : (
              <span />
            )}
            <p className="ml-auto">{t("note.frame.escHint")}</p>
          </div>
        </div>
      );
    }
    if (empty) {
      return editable ? (
        <button type="button" onClick={startEditing} className="block w-full cursor-text rounded-md p-3 text-left text-sm text-muted-foreground">
          {t("note.frame.empty")}
        </button>
      ) : (
        <p className="p-3 text-sm text-muted-foreground">{t("note.frame.empty")}</p>
      );
    }
    return (
      <div
        data-frame-box=""
        aria-busy={state === "pending" ? true : undefined}
        className={cn("relative overflow-hidden rounded-md", !showFrame && !tooLarge && "bg-muted/40")}
        style={{ height: `${shownHeight}px` }}
      >
        {showFrame ? <div ref={hostRef} data-frame-host="" className={cn("h-full w-full", dragHeight !== null && "pointer-events-none")} /> : null}
        {tooLarge ? notice(t("note.frame.tooLarge", { limit })) : null}
        {state === "stopped" ? notice(t("note.frame.navigated")) : null}
        {state === "hostFailed" ? notice(t("note.frame.hostFailed")) : null}
      </div>
    );
  })();

  // Controls follow the Mermaid block (see MermaidView.tsx): overlaid top-right, revealed on hover or focus, dim on touch.
  // Unlike Mermaid there is no click-to-edit area: a click inside the frame belongs to the snippet.
  return (
    <div ref={rootRef} data-state={state} className="group relative w-full rounded-md border border-border">
      {editing || empty ? null : (
        <div
          className={cn(
            "block-control-group z-10",
            "opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-60 [@media(hover:none)]:group-focus-within:opacity-100",
          )}
        >
          {state === "static" && executable ? (
            <span title={t("note.frame.scriptsOffHint")} className="rounded-sm border border-muted-foreground bg-popover px-2 py-1 text-xs text-muted-foreground">
              {t("note.frame.scriptsOff")}
            </span>
          ) : null}
          <button type="button" onClick={startEditing} className="block-control" aria-label={editable ? t("note.frame.editArea") : undefined}>
            {editable ? t("note.frame.edit") : t("note.frame.showSource")}
          </button>
          <BlockCopyButton text={source} />
        </div>
      )}
      {body}
      {editable && !editing && !empty && !tooLarge ? (
        <div
          role="separator"
          aria-orientation="horizontal"
          aria-label={t("note.frame.resize")}
          aria-valuenow={shownHeight}
          aria-valuemin={FRAME_HEIGHT_MIN}
          aria-valuemax={FRAME_HEIGHT_MAX}
          tabIndex={0}
          data-dragging={dragHeight !== null ? "" : undefined}
          className="group/resize flex h-3 cursor-row-resize touch-none select-none items-center justify-center rounded-b-md outline-none focus-visible:ring-2 focus-visible:ring-ring pointer-coarse:h-6"
          onPointerDown={handlePointerDown}
          onPointerMove={handlePointerMove}
          onPointerUp={endDrag}
          onPointerCancel={endDrag}
          onLostPointerCapture={endDrag}
          onKeyDown={handleResizeKeyDown}
        >
          <div aria-hidden="true" className="h-1 w-10 rounded-full bg-border transition-colors group-hover/resize:bg-muted-foreground group-data-[dragging]/resize:bg-ring" />
        </div>
      ) : null}
      <p role="status" className="sr-only">
        {announcement}
      </p>
    </div>
  );
}
