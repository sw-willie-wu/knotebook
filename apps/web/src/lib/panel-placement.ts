import { createContext, useContext } from "react";
import { useIsOverlay } from "@/lib/layout-tiers";

/** `auto`: below 1280 the right-hand panels float over the note, from 1280 they sit beside it. `docked`: they sit beside it at any width. */
export type PanelPlacementMode = "auto" | "docked";

export const PanelPlacementContext = createContext<PanelPlacementMode>("auto");

export function usePanelPlacementMode(): PanelPlacementMode {
  return useContext(PanelPlacementContext);
}

/** True when the panels currently float over the note (as opposed to the layout tier, which `useIsOverlay` reports alone). */
export function usePanelFloats(): boolean {
  const overlay = useIsOverlay();
  return usePanelPlacementMode() === "auto" && overlay;
}
