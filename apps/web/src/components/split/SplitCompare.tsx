import { useLayoutEffect, useMemo } from "react";
import { useVersionsPanelWidth, VERSIONS_PANEL_WIDTH_CSS_VAR, VERSIONS_PANEL_WIDTH_MIN } from "@/components/versions/versions-panel-width";
import { pickLayout } from "@/lib/split-layout";
import { useSplitPanelHostState } from "@/lib/split-panel-host-state";
import { CLOSED_SPLIT_SHELL, type SplitShell } from "./split-view-context";
import { SplitSecond } from "./SplitSecond";
import { useElementSize } from "./use-element-size";

export function SplitCompare({
  root,
  hostElement,
  noteId,
  active,
  onShell,
}: {
  root: HTMLElement | null;
  hostElement: HTMLElement | null;
  noteId: string | undefined;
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

  const shell = useMemo<SplitShell>(() => ({ layout, host: host.value, hostStyle: host.style }), [layout, host.value, host.style]);
  // Before paint, so the shell's classes and providers change in the same frame as the second note.
  useLayoutEffect(() => onShell(shell), [onShell, shell]);
  useLayoutEffect(() => () => onShell(CLOSED_SPLIT_SHELL), [onShell]);

  return <SplitSecond noteId={noteId} shown={shown} stacked={stacked} />;
}
