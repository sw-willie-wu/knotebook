import {
  createContext,
  useCallback,
  useContext,
  useMemo,
  useReducer,
  useRef,
  useState,
  type MutableRefObject,
  type ReactNode,
} from "react";
import { clearSearchMark } from "@/hooks/search-mark";
import { OVERLAY_QUERY, isPhone } from "@/lib/layout-tiers";
import { PhoneListContext } from "@/lib/phone-list";
import { isSidebarCollapsed } from "@/components/sidebar-collapsed";
import { SidebarDrawerContext } from "@/lib/sidebar-drawer";
import { EMPTY_SELECTION, reduceSelection, type SelectionOp, type SidebarSelection } from "@/lib/sidebar-selection";

/**
 * Lives in `lib/` to avoid import cycles (as `sidebar-drawer.ts`).
 * - Two contexts: the note page is AppShell's `children`, so consuming state there would repaint it on every tab switch;
 *   `SidebarTabActionsContext` holds only stable functions, `SidebarTabStateContext` is for sidebar components.
 * - Selection lives here so the static card and the drawer share it; switching tab, drawer Esc and starting a search end it.
 * - `showTab` reads refs instead of the drawer/phone-list contexts: the `SidebarDrawerContext.Provider` value in
 *   `AppShell` is a new object every render and would make the actions object change with it.
 */
export type SidebarTab = "recent" | "favorites" | "myNotes" | "workspace" | "shared" | "chat" | "trash";

export const SIDEBAR_TABS: readonly SidebarTab[] = ["recent", "favorites", "myNotes", "workspace", "shared", "chat", "trash"];
const TABS_WITHOUT_CHAT: readonly SidebarTab[] = SIDEBAR_TABS.filter((tab) => tab !== "chat");
export const DEFAULT_SIDEBAR_TAB: SidebarTab = "myNotes";
export const SIDEBAR_TAB_STORAGE_KEY = "sidebar.tab";

export function readSidebarTab(): SidebarTab {
  try {
    const raw = window.localStorage.getItem(SIDEBAR_TAB_STORAGE_KEY);
    return SIDEBAR_TABS.find((tab) => tab === raw) ?? DEFAULT_SIDEBAR_TAB;
  } catch {
    return DEFAULT_SIDEBAR_TAB;
  }
}

export function writeSidebarTab(tab: SidebarTab): void {
  try {
    window.localStorage.setItem(SIDEBAR_TAB_STORAGE_KEY, tab);
  } catch {
  }
}

export interface SidebarTabActions {
  /**
   * Switching to another tab ends selection (clicking the current one does not); by default it brings the list into view
   * (phone: back to the list; floating: opens the drawer). `reveal: false` switches the tab without moving the screen
   * (e.g. restoring the pre-tour tab).
   */
  showTab: (tab: SidebarTab, options?: { reveal?: boolean }) => void;
  updateSelection: (op: SelectionOp) => void;
  endSelectionIfActive: () => boolean;
  /**
   * Selection round counter. A batch records it at start and applies its result only if unchanged, even when the component
   * is gone (closing the drawer unmounts the action bar, but the selection remains).
   */
  getSelectionSession: () => number | null;
  /** Stable getter for callers outside the provider (`AppShell` hands it to the feature tour). */
  getTab: () => SidebarTab;
}
export interface SidebarTabState {
  tab: SidebarTab;
  /** The tabs the tab bar shows, in order; `chat` only once the chat status says it is shown. */
  tabs: readonly SidebarTab[];
  selection: SidebarSelection;
}

export const SidebarTabActionsContext = createContext<SidebarTabActions | null>(null);
export const SidebarTabStateContext = createContext<SidebarTabState | null>(null);

const NOOP_ACTIONS: SidebarTabActions = {
  showTab: () => {},
  updateSelection: () => {},
  endSelectionIfActive: () => false,
  getSelectionSession: () => null,
  getTab: () => DEFAULT_SIDEBAR_TAB,
};
const DEFAULT_STATE: SidebarTabState = { tab: DEFAULT_SIDEBAR_TAB, tabs: TABS_WITHOUT_CHAT, selection: EMPTY_SELECTION };

/**
 * `chatEnabled` undefined means the chat status hasn't arrived: a remembered `chat` tab stays (its panel shows loading) but the
 * tab bar doesn't show it yet. When chat isn't shown the remembered `chat` is shown as the default tab without being overwritten
 * in storage, so it comes back once chat is shown again.
 */
export function SidebarTabProvider({
  children,
  actionsRef,
  chatEnabled,
}: {
  children: ReactNode;
  actionsRef?: MutableRefObject<SidebarTabActions | null>;
  chatEnabled?: boolean;
}) {
  const [stored, setStored] = useState<SidebarTab>(readSidebarTab);
  const tab: SidebarTab = stored === "chat" && chatEnabled === false ? DEFAULT_SIDEBAR_TAB : stored;
  const tabs = chatEnabled === true ? SIDEBAR_TABS : TABS_WITHOUT_CHAT;
  const tabRef = useRef(tab);
  tabRef.current = tab;
  const chatEnabledRef = useRef(chatEnabled);
  chatEnabledRef.current = chatEnabled;
  const [selection, dispatchSelection] = useReducer(reduceSelection, EMPTY_SELECTION);
  // The shown tab also changes without showTab (the chat status arriving or changing); that ends selection like a switch does.
  const [selectionTab, setSelectionTab] = useState(tab);
  if (selectionTab !== tab) {
    setSelectionTab(tab);
    dispatchSelection({ type: "end" });
  }
  const selectionRef = useRef(selection);
  selectionRef.current = selection;
  const sessionRef = useRef(0);
  const drawer = useContext(SidebarDrawerContext);
  const drawerRef = useRef(drawer);
  drawerRef.current = drawer;
  const phoneList = useContext(PhoneListContext);
  const phoneListRef = useRef(phoneList);
  phoneListRef.current = phoneList;

  const showTab = useCallback((next: SidebarTab, options?: { reveal?: boolean }) => {
    if (next === "chat" && chatEnabledRef.current !== true) return;
    setStored(next);
    writeSidebarTab(next);
    if (next !== tabRef.current) {
      dispatchSelection({ type: "end" });
      clearSearchMark(); // switching tab with an empty search box = leaving search: clear the mark a search jump left in the note
    }
    if (options?.reveal === false) return;
    if (isPhone()) phoneListRef.current?.backToList();
    else if (window.matchMedia(OVERLAY_QUERY).matches || isSidebarCollapsed()) drawerRef.current?.setOpen(true);
  }, []);

  const endSelectionIfActive = useCallback(() => {
    if (!selectionRef.current.active) return false;
    dispatchSelection({ type: "end" });
    return true;
  }, []);

  const updateSelection = useCallback((op: SelectionOp) => {
    if (op.type === "start") sessionRef.current += 1;
    dispatchSelection(op);
  }, []);

  const getSelectionSession = useCallback(() => (selectionRef.current.active ? sessionRef.current : null), []);

  const getTab = useCallback(() => tabRef.current, []);

  const actions = useMemo<SidebarTabActions>(
    () => ({ showTab, updateSelection, endSelectionIfActive, getSelectionSession, getTab }),
    [showTab, updateSelection, endSelectionIfActive, getSelectionSession, getTab],
  );
  if (actionsRef) actionsRef.current = actions;
  const state = useMemo<SidebarTabState>(() => ({ tab, tabs, selection }), [tab, tabs, selection]);

  return (
    <SidebarTabActionsContext.Provider value={actions}>
      <SidebarTabStateContext.Provider value={state}>{children}</SidebarTabStateContext.Provider>
    </SidebarTabActionsContext.Provider>
  );
}

export function useSidebarTabActions(): SidebarTabActions {
  return useContext(SidebarTabActionsContext) ?? NOOP_ACTIONS;
}

export function useSidebarTabState(): SidebarTabState {
  return useContext(SidebarTabStateContext) ?? DEFAULT_STATE;
}
