import "@/i18n/frame-strings";
import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState, type JSX, type KeyboardEvent, type PointerEvent } from "react";
import { useTranslation } from "react-i18next";
import { QueryClientContext, type QueryClient } from "@tanstack/react-query";
import {
  FRAME_HEIGHT_MAX,
  FRAME_HEIGHT_MIN,
  FRAME_HTML_MAX_BYTES,
  clampFrameHeight,
  frameHtmlBytes,
  frameHtmlTooLarge,
  frameRunAllowed,
  type AuthConfigDto,
  type FrameScriptsPolicy,
} from "@knotebook/shared";
import { fetchAuthConfig, useAuthConfig } from "@/api/authConfig";
import { BlockCopyButton } from "@/components/block-copy/BlockCopyButton";
import { useIsPhone } from "@/lib/layout-tiers";
import { formatNoteLimit } from "@/lib/note-size-guard";
import { hasExecutableContent, mountSandboxFrame, type SandboxFrameMode, type SandboxFrameState } from "@/lib/sandbox-frame";
import { MERMAID_ROOT_MARGIN, scrollRootOf } from "@/lib/scroll-root";
import { cn } from "@/lib/utils";
import { FrameRunContext } from "./context";

export type FrameViewState = "empty" | "tooLarge" | "pending" | "static" | "running" | "hostFailed" | "stopped" | "editing";

export const FRAME_RESIZE_STEP = 16;

const SIZE_COUNT_FROM_BYTES = FRAME_HTML_MAX_BYTES * 0.8;

// Only min sizes: `.block-control` is unlayered CSS, so a utility padding or font size would lose to it.
const RUN_CONTROL = "block-control pointer-coarse:min-h-11 pointer-coarse:min-w-11";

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

interface FrameRunSetting {
  /** False while the site's setting is loading, failed to load, or there is nowhere to ask: unknown never runs. */
  known: boolean;
  frameScripts: FrameScriptsPolicy | undefined;
  refetch: (() => Promise<AuthConfigDto>) | null;
}

const NO_SETTING: FrameRunSetting = { known: false, frameScripts: undefined, refetch: null };

export function FrameView(props: FrameViewProps): JSX.Element {
  const source = typeof props.html === "string" ? props.html : "";
  const executable = useMemo(() => !frameHtmlTooLarge(source) && hasExecutableContent(source), [source]);
  // BlockNote also renders blocks into React roots of its own (copy, drag image, full HTML), outside the app's providers.
  const queryClient = useContext(QueryClientContext);
  return queryClient === undefined ? (
    <FrameViewBody {...props} executable={executable} setting={NO_SETTING} />
  ) : (
    <FrameViewWithSetting {...props} executable={executable} queryClient={queryClient} />
  );
}

function FrameViewWithSetting({ queryClient, ...props }: FrameViewProps & { executable: boolean; queryClient: QueryClient }): JSX.Element {
  const config = useAuthConfig({ enabled: props.executable });
  const setting: FrameRunSetting = { known: config.isSuccess, frameScripts: config.data?.frameScripts, refetch: () => fetchAuthConfig(queryClient) };
  return <FrameViewBody {...props} setting={setting} />;
}

/**
 * The page never parses the source: it goes to `mountSandboxFrame` and to a textarea as text, nothing else. A frame is
 * mounted once per source, title, mode and "Show again"; a height change or a re-render keeps the mounted frame.
 */
function FrameViewBody({
  html,
  height,
  editable,
  onChange,
  onResize,
  initiallyEditing = false,
  onClose,
  executable,
  setting,
}: FrameViewProps & { executable: boolean; setting: FrameRunSetting }): JSX.Element {
  const { t } = useTranslation();
  const source = typeof html === "string" ? html : "";
  const storedHeight = clampFrameHeight(height);
  const empty = source.trim() === "";
  const tooLarge = frameHtmlTooLarge(source);
  const runContext = useContext(FrameRunContext);
  const runAllowed = executable && setting.known && frameRunAllowed(runContext, setting.frameScripts);
  const title = t(executable && !runAllowed ? "note.frame.frameTitleNoRun" : "note.frame.frameTitle");

  // In this view's memory only: a reload, a remount, another tab and every collaborator start static.
  const [run, setRun] = useState<{ source: string } | null>(null);
  const [runEnded, setRunEnded] = useState(false);
  const [renderedSource, setRenderedSource] = useState(source);
  const endRun = (): void => {
    setRun(null);
    setRunEnded(true);
  };
  // During render, not in an effect: the new source or the new setting must never reach a run frame, not even for one commit.
  if (renderedSource !== source) setRenderedSource(source);
  if (run !== null && (renderedSource !== source || !runAllowed)) endRun();
  const mode: SandboxFrameMode = run !== null && run.source === source && runAllowed ? "run" : "static";

  const [editing, setEditing] = useState(initiallyEditing && editable);
  const [draft, setDraft] = useState(source);
  // The source when the editor opened: a peer's change that arrives while it is open must not count as the user's edit.
  const openedWith = useRef(source);

  const rootRef = useRef<HTMLDivElement>(null);
  const hostRef = useRef<HTMLDivElement>(null);
  // Without IntersectionObserver everything counts as near: better to show all than none.
  const [near, setNear] = useState(() => !hasIntersectionObserver());
  const [generation, setGeneration] = useState(0);
  const [reported, setReported] = useState<{ key: string; state: SandboxFrameState; mode: SandboxFrameMode } | null>(null);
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
  const mountKey = showFrame ? `${generation}\n${mode}\n${title}\n${source}` : null;
  const current = reported !== null && reported.key === mountKey ? reported : null;
  const frameState: SandboxFrameState = current?.state ?? "loading";

  // A layout effect, so the "loading" the module reports synchronously replaces a previous mount's state before paint.
  useLayoutEffect(() => {
    const host = hostRef.current;
    if (mountKey === null || host === null) return;
    const handle = mountSandboxFrame(host, {
      html: source,
      mode,
      title,
      onState: (state, shown) => {
        // A run frame moved in the DOM reloads as static: the reader gets the static frame and Run back, not a running label.
        if (mode === "run" && state === "loading" && shown === "static") return endRun();
        setReported({ key: mountKey, state, mode: shown });
      },
    });
    return () => handle.destroy();
  }, [mountKey, mode, source, title]);

  const state: FrameViewState = editing
    ? "editing"
    : empty
      ? "empty"
      : tooLarge
        ? "tooLarge"
        : !near || frameState === "loading"
          ? "pending"
          : frameState === "shown"
            ? mode === "run" && current?.mode === "run"
              ? "running"
              : "static"
            : frameState === "stopped"
              ? "stopped"
              : "hostFailed";
  // Asked for run, answered static: the host's setting said off after this page last read it.
  const siteOff = state === "static" && mode === "run";
  const offerRun = state === "static" && mode === "static" && runAllowed;
  const offerStop = mode === "run" && (state === "pending" || state === "running");

  // Whatever happened between pressing Run and the setting's answer (a new source, Edit, Show again, unmount) wins.
  const pressEpoch = useRef(0);
  const pressPending = useRef(false);
  const latest = useRef({ mountKey, state });
  useLayoutEffect(() => {
    latest.current = { mountKey, state };
  });
  useLayoutEffect(() => {
    pressEpoch.current += 1;
  }, [source]);
  useEffect(() => {
    return () => {
      pressEpoch.current += 1;
    };
  }, []);

  const pressRun = async (): Promise<void> => {
    const refetch = setting.refetch;
    if (pressPending.current || refetch === null) return;
    pressPending.current = true;
    const at = { epoch: pressEpoch.current, mountKey, source };
    try {
      const fresh = await refetch();
      const now = latest.current;
      if (pressEpoch.current !== at.epoch || now.mountKey !== at.mountKey || now.state !== "static") return;
      // A refused answer is already in the cache, which takes the button away.
      if (frameRunAllowed(runContext, fresh.frameScripts)) {
        setRunEnded(false);
        setRun({ source: at.source });
      }
    } catch {
      // A failed request leaves the setting unknown, which takes the button away; a superseded one runs nothing.
    } finally {
      pressPending.current = false;
    }
  };

  const startEditing = (): void => {
    pressEpoch.current += 1;
    if (run !== null) endRun();
    setDraft(source);
    openedWith.current = source;
    setEditing(true);
  };

  const showAgain = (): void => {
    pressEpoch.current += 1;
    setRun(null);
    setGeneration((g) => g + 1);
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
  const announcement =
    state === "running"
      ? t("note.frame.running")
      : siteOff
        ? t("note.frame.scriptsSiteOff")
        : state === "stopped"
          ? t("note.frame.navigated")
          : state === "hostFailed"
            ? t("note.frame.hostFailed")
            : runEnded
              ? t("note.frame.stoppedStatus")
              : "";

  const notice = (text: string) => (
    <div className="absolute inset-0 flex flex-col items-center justify-center gap-2 bg-background p-4 text-center text-sm text-muted-foreground">
      <p>{text}</p>
      {state === "stopped" || state === "hostFailed" ? (
        <button type="button" className="rounded-sm border border-input px-2 py-1 text-xs text-foreground hover:bg-muted" onClick={showAgain}>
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
            // Run and Stop stay in sight: a reader should not have to hover to find how to stop a running frame, or why
            // pressing Run left it static.
            offerRun || offerStop || siteOff
              ? "opacity-100"
              : "opacity-0 transition-opacity group-hover:opacity-100 group-focus-within:opacity-100 [@media(hover:none)]:opacity-60 [@media(hover:none)]:group-focus-within:opacity-100",
          )}
        >
          {siteOff ? (
            <span className="rounded-sm border border-muted-foreground bg-popover px-2 py-1 text-xs text-muted-foreground">{t("note.frame.scriptsSiteOff")}</span>
          ) : state === "static" && executable && !runAllowed ? (
            <span title={t("note.frame.scriptsOffHint")} className="rounded-sm border border-muted-foreground bg-popover px-2 py-1 text-xs text-muted-foreground">
              {t("note.frame.scriptsOff")}
            </span>
          ) : null}
          {offerRun ? (
            <button type="button" onClick={() => void pressRun()} className={RUN_CONTROL} aria-label={t("note.frame.runLabel")}>
              <span aria-hidden="true">▶ </span>
              {t("note.frame.run")}
            </button>
          ) : null}
          {offerStop ? (
            <button type="button" onClick={endRun} className={RUN_CONTROL} aria-label={t("note.frame.stopLabel")}>
              <span aria-hidden="true">■ </span>
              {t("note.frame.stop")}
            </button>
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
