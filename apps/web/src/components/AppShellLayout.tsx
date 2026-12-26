import { useState } from "react";
import { Outlet } from "react-router";
import { AppShell } from "@/components/AppShell";
import { SplitView } from "@/components/split/SplitView";
import { BlockAnchorContext } from "@/hooks/block-anchor-context";
import { AppShellInertContext } from "@/lib/app-shell-inert";
import { NotePageBridgeContext, OpenNotePagesContext, useNotePageRegistry } from "@/lib/note-page-bridge";

/** Sidebar shell mounts once so list scroll and selection mode survive route changes. */
export function AppShellLayout() {
  const [inert, setInert] = useState(false);
  const { bridge, pages, firstAnchors } = useNotePageRegistry();
  return (
    <AppShellInertContext.Provider value={setInert}>
      <NotePageBridgeContext.Provider value={bridge}>
        <OpenNotePagesContext.Provider value={pages}>
          <BlockAnchorContext.Provider value={firstAnchors}>
            <AppShell inert={inert}>
              <SplitView>
                <Outlet />
              </SplitView>
            </AppShell>
          </BlockAnchorContext.Provider>
        </OpenNotePagesContext.Provider>
      </NotePageBridgeContext.Provider>
    </AppShellInertContext.Provider>
  );
}
