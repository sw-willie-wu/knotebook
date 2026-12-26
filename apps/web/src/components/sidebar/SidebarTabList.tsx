import { useRef, type KeyboardEvent } from "react";
import { useTranslation } from "react-i18next";
import { useSidebarTabActions, useSidebarTabState, type SidebarTab } from "@/lib/sidebar-tab";
import { visibleTabSpecs } from "@/components/sidebar/tab-specs";
import { tourTarget } from "@/lib/tour-targets";

export function sidebarTabId(idBase: string, tab: SidebarTab): string {
  return `${idBase}-tab-${tab}`;
}

export function sidebarPanelId(idBase: string): string {
  return `${idBase}-panel`;
}

/** `idBase` comes from the caller's `useId`: the static card and the drawer are two instances and their ids must not collide. */
export function SidebarTabList({ idBase }: { idBase: string }) {
  const { t } = useTranslation();
  const { tab: current, tabs } = useSidebarTabState();
  const { showTab } = useSidebarTabActions();
  // A remembered chat tab is current before the chat status arrives, while the bar doesn't show it yet: keep one tab reachable with Tab.
  const focusable = tabs.includes(current) ? current : tabs[0];
  const buttonRefs = useRef<Record<SidebarTab, HTMLButtonElement | null>>({
    recent: null,
    favorites: null,
    myNotes: null,
    workspace: null,
    shared: null,
    chat: null,
    trash: null,
  });

  function moveTo(tab: SidebarTab): void {
    showTab(tab);
    buttonRefs.current[tab]?.focus();
  }

  function handleKeyDown(event: KeyboardEvent<HTMLButtonElement>, index: number): void {
    const last = tabs.length - 1;
    let target: number;
    switch (event.key) {
      case "ArrowRight":
        target = index === last ? 0 : index + 1;
        break;
      case "ArrowLeft":
        target = index === 0 ? last : index - 1;
        break;
      case "Home":
        target = 0;
        break;
      case "End":
        target = last;
        break;
      default:
        return;
    }
    event.preventDefault();
    moveTo(tabs[target]);
  }

  return (
    <div role="tablist" aria-label={t("sidebar.tabsLabel")} {...tourTarget("tabs")} className="mx-2 mt-2 flex border-b border-border">
      {visibleTabSpecs(tabs).map(({ id, labelKey, Icon }, index) => {
        const selected = id === current;
        const name = t(labelKey);
        return (
          <button
            key={id}
            ref={(node) => {
              buttonRefs.current[id] = node;
            }}
            type="button"
            role="tab"
            id={sidebarTabId(idBase, id)}
            aria-selected={selected}
            aria-controls={sidebarPanelId(idBase)}
            aria-label={name}
            title={name}
            tabIndex={id === focusable ? 0 : -1}
            onClick={() => showTab(id)}
            onKeyDown={(event) => handleKeyDown(event, index)}
            className={
              selected
                ? "flex h-11 flex-1 items-center justify-center border-b-2 -mb-px transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 pointer-fine:h-9 border-brand text-brand-on-soft"
                : "flex h-11 flex-1 items-center justify-center border-b-2 -mb-px transition-colors focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 pointer-fine:h-9 border-transparent text-muted-foreground hover:text-foreground"
            }
          >
            <Icon aria-hidden="true" className="h-4 w-4" />
          </button>
        );
      })}
    </div>
  );
}
