import { useState } from "react";
import { Outlet } from "react-router";
import { AppShell } from "@/components/AppShell";
import { SplitView } from "@/components/split/SplitView";
import { BlockAnchorContext } from "@/hooks/block-anchor-context";
import { AppShellInertContext } from "@/lib/app-shell-inert";
import { NoteOpenerContext, SetNoteOpenerContext, type NoteOpener } from "@/lib/note-navigation-context";
import { NotePageBridgeContext, OpenNotePagesContext, useNotePageRegistry } from "@/lib/note-page-bridge";

/** Sidebar shell mounts once so list scroll and selection mode survive route changes. */
export function AppShellLayout() {
  const [inert, setInert] = useState(false);
  const { bridge, pages, firstAnchors } = useNotePageRegistry();
  const [opener, setOpener] = useState<NoteOpener | null>(null);
  return (
    <AppShellInertContext.Provider value={setInert}>
      <NotePageBridgeContext.Provider value={bridge}>
        <OpenNotePagesContext.Provider value={pages}>
          <BlockAnchorContext.Provider value={firstAnchors}>
            <SetNoteOpenerContext.Provider value={setOpener}>
              <NoteOpenerContext.Provider value={opener}>
                <AppShell inert={inert}>
                  <SplitView>
                    <Outlet />
                  </SplitView>
                </AppShell>
              </NoteOpenerContext.Provider>
            </SetNoteOpenerContext.Provider>
          </BlockAnchorContext.Provider>
        </OpenNotePagesContext.Provider>
      </NotePageBridgeContext.Provider>
    </AppShellInertContext.Provider>
  );
}
