import { lazy, useState } from "react";
import { Outlet, useLocation, useNavigate } from "react-router";
import { AppShell } from "@/components/AppShell";
import { SidebarLazyBoundary } from "@/components/sidebar/SidebarLazyBoundary";
import { BlockAnchorContext } from "@/hooks/block-anchor-context";
import { AppShellInertContext } from "@/lib/app-shell-inert";
import { NotePageBridgeContext, OpenNotePagesContext, useNotePageRegistry } from "@/lib/note-page-bridge";
import { useIsPhone } from "@/lib/layout-tiers";
import { readPaneNoteId, withoutPane } from "@/lib/split-pane";

// Load only this way: a static import moves NoteEditor (BlockNote) into the entry chunk (scripts/check-bundle-size.mjs).
const SecondaryNotePane = lazy(() => import("@/components/SecondaryNotePane").then((m) => ({ default: m.SecondaryNotePane })));

/** Sidebar shell mounts once so list scroll and selection mode survive route changes. */
export function AppShellLayout() {
  const [inert, setInert] = useState(false);
  const { bridge, pages, firstAnchors } = useNotePageRegistry();
  const location = useLocation();
  const navigate = useNavigate();
  const phone = useIsPhone();
  // #579: secondary pane only on wider screens; on phones the param is ignored (single-page navigation).
  const paneNoteId = phone ? null : readPaneNoteId(location.search);
  return (
    <AppShellInertContext.Provider value={setInert}>
      <NotePageBridgeContext.Provider value={bridge}>
        <OpenNotePagesContext.Provider value={pages}>
          <BlockAnchorContext.Provider value={firstAnchors}>
            <AppShell inert={inert}>
              {paneNoteId === null ? (
                <Outlet />
              ) : (
                <div className="flex min-h-0 min-w-0 flex-1">
                  <div className="flex min-h-0 min-w-0 flex-1 flex-col">
                    <Outlet />
                  </div>
                  <SidebarLazyBoundary chunk="splitPane" fallback={null} errorClassName="p-3">
                    <SecondaryNotePane
                      key={paneNoteId}
                      noteId={paneNoteId}
                      onClose={() => void navigate({ pathname: location.pathname, search: withoutPane(location.search), hash: location.hash }, { replace: true })}
                    />
                  </SidebarLazyBoundary>
                </div>
              )}
            </AppShell>
          </BlockAnchorContext.Provider>
        </OpenNotePagesContext.Provider>
      </NotePageBridgeContext.Provider>
    </AppShellInertContext.Provider>
  );
}
