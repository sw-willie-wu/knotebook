import { lazy, useEffect, useMemo, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router";
import { SidebarLazyBoundary } from "@/components/sidebar/SidebarLazyBoundary";
import { isCoarsePointer, isPhone, subscribeViewport } from "@/lib/layout-tiers";
import { useOpenNotePages } from "@/lib/note-page-bridge";
import { PanelPlacementContext } from "@/lib/panel-placement";
import { useRealLocation } from "@/lib/real-location";
import { isCompareOffered } from "@/lib/split-offer";
import { SplitPanelHostContext } from "@/lib/split-panel-host";
import { noteIdOfHref, noteRouteParamsKey, readPaneNoteId, withoutPane } from "@/lib/split-pane";
import { cn } from "@/lib/utils";
import { CLOSED_SPLIT_SHELL, SplitViewContext, type SplitShell, type SplitViewValue } from "./split-view-context";

// Load only this way: a static import moves NoteView and NoteEditor (BlockNote) into the entry chunk (scripts/check-bundle-size.mjs).
const SplitCompare = lazy(() => import("./SplitCompare").then((m) => ({ default: m.SplitCompare })));

// `isPhone()` as well as the width: the wrappers' `max-sm:contents` follows the same query, and the two must never disagree.
function compareOffered(): boolean {
  return !isPhone() && isCompareOffered({ width: window.innerWidth, height: window.innerHeight, coarsePointer: isCoarsePointer() });
}

function useCompareOffered(): boolean {
  return useSyncExternalStore(subscribeViewport, compareOffered, () => false);
}

/**
 * Always the same elements around the route's page, so opening, closing or re-flowing the compare view never remounts the
 * first note; only the notes area's orientation class changes. On phones every wrapper is `display: contents`, so the page
 * keeps scrolling the document as before.
 */
export function SplitView({ children }: { children: ReactNode }) {
  const { t } = useTranslation();
  const location = useLocation();
  const realLocation = useRealLocation();
  const navigate = useNavigate();
  const offered = useCompareOffered();
  const paramsKey = noteRouteParamsKey(location.pathname);
  const paneId = paramsKey === null ? null : readPaneNoteId(location.search);
  const comparing = paneId !== null && offered;

  // A phone, or a phone held sideways, never brings the second note back: rotation must not reopen it.
  const dropOnPhone = paneId !== null && !offered;
  const inModal = (realLocation?.state as { backgroundLocation?: unknown } | null | undefined)?.backgroundLocation !== undefined;
  useEffect(() => {
    if (!dropOnPhone || inModal) return;
    void navigate({ pathname: location.pathname, search: withoutPane(location.search), hash: location.hash }, { replace: true, state: location.state });
  }, [dropOnPhone, inModal, location, navigate]);

  // Only a registration for the current params counts: right after a URL change that swaps the two notes, the first view still
  // reports the previous note until it re-resolves. Both ids are lower case (the server's, and `readPaneNoteId`'s).
  const first = useOpenNotePages().find((page) => page.side === "first");
  const firstId = first !== undefined && first.paramsKey === paramsKey ? first.noteId : undefined;
  // The id in a `/notes/<id>` address is known before the first view has resolved, which a slug address is not.
  const sameNote = paneId !== null && (noteIdOfHref(location.pathname) === paneId || (firstId !== undefined && firstId === paneId));
  const active = comparing && !sameNote;

  const [root, setRoot] = useState<HTMLElement | null>(null);
  const [hostElement, setHostElement] = useState<HTMLElement | null>(null);
  const [shell, setShell] = useState<SplitShell>(CLOSED_SPLIT_SHELL);
  // Applied only while comparing, so the closed state is right in the render that closes the view, before the compare code's
  // unmount reset lands.
  const current = comparing ? shell : CLOSED_SPLIT_SHELL;
  const layout = active ? current.layout : null;
  const secondShown = layout === "row" || layout === "stacked";
  const stacked = layout === "stacked";

  const activeSide = current.activeSide;
  const value = useMemo<SplitViewValue>(() => ({ secondShown, activeSide }), [secondShown, activeSide]);

  return (
    <SplitViewContext.Provider value={value}>
      <PanelPlacementContext.Provider value={active && current.host !== null ? "docked" : "auto"}>
        <SplitPanelHostContext.Provider value={active ? current.host : null}>
          <div ref={setRoot} data-split-layout={secondShown ? layout : undefined} className="flex min-h-0 min-w-0 flex-1 max-sm:contents">
            <div className={cn("flex min-h-0 min-w-0 flex-1 max-sm:contents", stacked && "flex-col")}>
              <div
                data-split-side="first"
                role={secondShown ? "region" : undefined}
                aria-label={secondShown ? t("split.firstLabel") : undefined}
                className="flex min-h-0 min-w-0 flex-1 flex-col max-sm:contents"
              >
                {children}
              </div>
              {comparing && (
                <SidebarLazyBoundary chunk="splitPane" fallback={null} errorClassName="p-3">
                  <SplitCompare root={root} hostElement={hostElement} noteId={sameNote ? undefined : paneId} firstId={firstId} active={active} onShell={setShell} />
                </SidebarLazyBoundary>
              )}
            </div>
            {/* Hidden while empty, so no gap shows beside a single note; it must not clip overflow (the panel's resize handle sticks out past its left edge). */}
            <div ref={setHostElement} style={current.hostStyle} className="ml-3 flex empty:hidden" />
          </div>
        </SplitPanelHostContext.Provider>
      </PanelPlacementContext.Provider>
    </SplitViewContext.Provider>
  );
}
