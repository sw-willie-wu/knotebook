import { lazy, useMemo, useState } from "react";
import { Outlet, useLocation, useNavigate } from "react-router";
import { SidebarLazyBoundary } from "@/components/sidebar/SidebarLazyBoundary";
import { AppShell } from "@/components/AppShell";
import { BlockAnchorContext, NO_BLOCK_ANCHOR, type BlockAnchorApi } from "@/hooks/block-anchor-context";
import { AppShellInertContext } from "@/lib/app-shell-inert";
import { NotePageControlsContext, type NotePageControls } from "@/lib/note-page-controls";
import { NotePageBridgeContext, type NotePageBridge } from "@/lib/note-page-bridge";
import { useIsPhone } from "@/lib/layout-tiers";
import { readPaneNoteId, withoutPane } from "@/lib/split-pane";

// Load only this way: a static import moves NoteEditor (BlockNote) into the entry chunk (scripts/check-bundle-size.mjs).
const SecondaryNotePane = lazy(() => import("@/components/SecondaryNotePane").then((m) => ({ default: m.SecondaryNotePane })));

/** Sidebar shell mounts once so list scroll and selection mode survive route changes. */
export function AppShellLayout() {
  const [inert, setInert] = useState(false);
  const [controls, setControls] = useState<NotePageControls | null>(null);
  const [anchors, setAnchors] = useState<BlockAnchorApi | null>(null);
  const bridge = useMemo<NotePageBridge>(() => ({ setControls, setAnchors }), []);
  const location = useLocation();
  const navigate = useNavigate();
  const phone = useIsPhone();
  // #579: secondary pane only on wider screens; on phones the param is ignored (single-page navigation).
  const paneNoteId = phone ? null : readPaneNoteId(location.search);
  return (
    <AppShellInertContext.Provider value={setInert}>
      <NotePageBridgeContext.Provider value={bridge}>
        <NotePageControlsContext.Provider value={controls}>
          <BlockAnchorContext.Provider value={anchors ?? NO_BLOCK_ANCHOR}>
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
        </NotePageControlsContext.Provider>
      </NotePageBridgeContext.Provider>
    </AppShellInertContext.Provider>
  );
}
