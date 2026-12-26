import { createContext, useContext, type CSSProperties } from "react";
import type { SplitLayout } from "@/lib/split-layout";
import type { SplitPanelHost } from "@/lib/split-panel-host";

export interface SplitViewValue {
  /** Both notes are on screen: not while the second is hidden for lack of room, nor when it names the first note. */
  secondShown: boolean;
}

/** Null outside the shell (tests that render a view alone). */
export const SplitViewContext = createContext<SplitViewValue | null>(null);

export function useSplitView(): SplitViewValue | null {
  return useContext(SplitViewContext);
}

/** What the lazy compare code measured, for the shell to apply. `layout` is null until it reports: the first note stays single. */
export interface SplitShell {
  layout: SplitLayout | null;
  host: SplitPanelHost | null;
  hostStyle: CSSProperties | undefined;
}

export const CLOSED_SPLIT_SHELL: SplitShell = { layout: null, host: null, hostStyle: undefined };
