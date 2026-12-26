import { useContext, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import { useLocation } from "react-router";
import { SetNoteOpenerContext } from "@/lib/note-navigation-context";
import { useVersionsPanelWidth, VERSIONS_PANEL_WIDTH_CSS_VAR, VERSIONS_PANEL_WIDTH_MIN } from "@/components/versions/versions-panel-width";
import type { SplitSide } from "@/lib/note-page-controls";
import { notesAreaWidth, pickLayout } from "@/lib/split-layout";
import { readPaneAnchor } from "@/lib/split-open-plan";
import { useSplitPanelHostState } from "@/lib/split-panel-host-state";
import { CLOSED_SPLIT_SHELL, type SplitShell } from "./split-view-context";
import { SplitSecond } from "./SplitSecond";
import { useNoteOpener } from "./use-note-opener";
import { useElementSize } from "./use-element-size";

/**
 * The side the last focus or press landed in. The panel host sits beside both notes, so what happens in it counts for the side
 * that owns the open panel; anything outside the notes area (menus and dialogs portaled to the body, the sidebar) changes nothing.
 */
function useActiveSide(
  root: HTMLElement | null,
  hostElement: HTMLElement | null,
  panelOwner: SplitSide | null,
  firstId: string | undefined,
  secondId: string | undefined,
): SplitSide {
  const [side, setSide] = useState<SplitSide>("first");
  // The active one is a note, not a position: when a swap exchanges the two, the side flips with it. Only complete pairs
  // count, since the first id is undefined while that note re-resolves.
  const pairRef = useRef<{ first: string; second: string } | null>(null);
  useLayoutEffect(() => {
    if (firstId === undefined || secondId === undefined) return;
    const previous = pairRef.current;
    pairRef.current = { first: firstId, second: secondId };
    if (previous?.first === secondId && previous.second === firstId) setSide((current) => (current === "first" ? "second" : "first"));
  }, [firstId, secondId]);
  const ownerRef = useRef(panelOwner);
  ownerRef.current = panelOwner;
  useEffect(() => {
    if (root === null) return;
    const onEvent = (event: Event) => {
      const target = event.target;
      if (!(target instanceof Element)) return;
      const part = target.closest("[data-split-side]");
      if (part !== null && root.contains(part)) setSide(part.getAttribute("data-split-side") === "second" ? "second" : "first");
      else if (hostElement?.contains(target) && ownerRef.current !== null) setSide(ownerRef.current);
    };
    root.addEventListener("focusin", onEvent);
    // Capture: a press on something that stops propagation still makes its note the active one.
    root.addEventListener("pointerdown", onEvent, true);
    return () => {
      root.removeEventListener("focusin", onEvent);
      root.removeEventListener("pointerdown", onEvent, true);
    };
  }, [root, hostElement]);
  return side;
}

export function SplitCompare({
  root,
  hostElement,
  noteId,
  firstId,
  active,
  onShell,
}: {
  root: HTMLElement | null;
  hostElement: HTMLElement | null;
  noteId: string | undefined;
  /** The first view's note for the current address; undefined while it resolves. */
  firstId: string | undefined;
  active: boolean;
  onShell: (shell: SplitShell) => void;
}) {
  // The root's width is `<main>`'s content width: the host sits inside it, so a panel opening never changes it.
  const size = useElementSize(root);
  const stored = useVersionsPanelWidth();
  const host = useSplitPanelHostState({
    stored,
    mainWidth: size.width,
    panelMin: VERSIONS_PANEL_WIDTH_MIN,
    widthVar: VERSIONS_PANEL_WIDTH_CSS_VAR,
    element: hostElement,
  });
  const layout = pickLayout({
    mainWidth: size.width,
    mainHeight: size.height,
    panelOwned: host.value.panelOwner !== null,
    panelWidth: host.value.shownWidth,
  });
  const shown = active && layout !== "first-only";
  const stacked = shown && layout === "stacked";

  const activeSide = useActiveSide(root, hostElement, host.value.panelOwner, firstId, noteId);

  const shell = useMemo<SplitShell>(
    () => ({ layout, host: host.value, hostStyle: host.style, activeSide }),
    [layout, host.value, host.style, activeSide],
  );
  // Before paint, so the shell's classes and providers change in the same frame as the second note.
  useLayoutEffect(() => onShell(shell), [onShell, shell]);
  useLayoutEffect(() => () => onShell(CLOSED_SPLIT_SHELL), [onShell]);

  // What the layout rule reads, never a size the divider changes, so a drag can't re-flow the layout.
  const axisSize = stacked
    ? size.height
    : notesAreaWidth({ mainWidth: size.width, panelOwned: host.value.panelOwner !== null, panelWidth: host.value.shownWidth });

  // Registered with the shell, which also holds the sidebar: a link to a note open here is focused there, not opened twice.
  const opener = useNoteOpener(shown);
  const setOpener = useContext(SetNoteOpenerContext);
  useLayoutEffect(() => {
    setOpener?.(opener);
    return () => setOpener?.(null);
  }, [setOpener, opener]);

  // The section a link named in the note this view opens; only for that note.
  const anchorState = useLocation().state;
  const initialAnchor = useMemo(() => {
    const anchor = readPaneAnchor(anchorState);
    return anchor !== null && noteId !== undefined && anchor.noteId.toLowerCase() === noteId.toLowerCase() ? anchor : undefined;
  }, [anchorState, noteId]);

  return <SplitSecond noteId={noteId} initialAnchor={initialAnchor} shown={shown} stacked={stacked} axisSize={axisSize} />;
}
