import { useLayoutEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { SEARCH_GROUP_KINDS, type SearchGroupKind } from "@knotebook/shared";
import { Check, Minus, Plus } from "@/components/ui/icons";
import { cn } from "@/lib/utils";
import { PHONE_LIST_HEADER_STICKY } from "../phone-bar";

export type ChipState = "searching" | "partial" | "failed" | "notApplicable" | { count: number };

export function chipStateLabel(t: (key: string) => string, state: ChipState): string {
  if (typeof state === "object") return String(state.count);
  return t({ searching: "searchResults.searching", partial: "searchResults.partialShort", failed: "searchResults.failedShort", notApplicable: "searchResults.notApplicable" }[state]);
}

/** Sets where the headings stick on phones, where the row itself is stuck under the top bar. */
export const CHIPS_HEIGHT_VAR = "--search-chips-h";

export function KindChips({
  states,
  hidden,
  slow,
  onToggle,
  chipRef,
}: {
  states: Record<SearchGroupKind, ChipState>;
  hidden: readonly SearchGroupKind[];
  /** The search has taken long enough to show that it is still going. */
  slow: boolean;
  onToggle: (kind: SearchGroupKind) => void;
  chipRef: (kind: SearchGroupKind, el: HTMLButtonElement | null) => void;
}) {
  const { t, i18n } = useTranslation();
  const rowRef = useRef<HTMLDivElement>(null);
  const shown = SEARCH_GROUP_KINDS.map((k) => chipStateLabel(t, states[k])).join();
  useLayoutEffect(() => {
    const row = rowRef.current;
    if (row === null) return;
    const fit = () => {
      // Measured with the long names every time, or a row that has become wide enough would keep the short ones.
      row.removeAttribute("data-short");
      const tops = Array.from(row.children, (el) => (el as HTMLElement).offsetTop);
      if (new Set(tops).size > 1) row.setAttribute("data-short", "");
      row.parentElement?.style.setProperty(CHIPS_HEIGHT_VAR, `${row.offsetHeight}px`);
    };
    fit();
    const observer = new ResizeObserver(fit);
    observer.observe(row);
    return () => observer.disconnect();
  }, [shown, i18n.language]);
  return (
    <div
      ref={rowRef}
      role="group"
      aria-label={t("searchResults.kinds")}
      className={cn("group/chips flex shrink-0 flex-wrap gap-[3px] px-2 pt-2.5 pb-1 max-sm:gap-1.5 max-sm:pt-1 max-sm:pb-2", PHONE_LIST_HEADER_STICKY)}
    >
      {SEARCH_GROUP_KINDS.map((kind) => {
        const state = states[kind];
        const off = state === "notApplicable";
        const on = !off && !hidden.includes(kind);
        const Icon = off ? Minus : on ? Check : Plus;
        return (
          <button
            key={kind}
            ref={(el) => chipRef(kind, el)}
            type="button"
            data-kind={kind}
            aria-pressed={on}
            aria-label={`${t(`searchResults.kind.${kind}`)} ${chipStateLabel(t, state)}`}
            disabled={off}
            onClick={() => onToggle(kind)}
            className={cn(
              "inline-flex min-h-6 items-center gap-1 whitespace-nowrap rounded-full border px-1.5 text-xs leading-[18px] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring max-sm:min-h-9 max-sm:px-[9px] max-sm:text-[13px] pointer-coarse:min-h-9",
              on ? "border-transparent bg-brand-soft font-semibold text-brand-on-soft hover:bg-brand-soft-strong" : "border-border text-muted-foreground",
              off ? "border-dashed" : !on && "hover:bg-accent hover:text-accent-foreground",
            )}
          >
            <Icon aria-hidden="true" className="size-3 shrink-0" />
            <span className="group-data-short/chips:hidden">{t(`searchResults.kind.${kind}`)}</span>
            <span className="hidden group-data-short/chips:inline">{t(`searchResults.shortKind.${kind}`)}</span>
            {typeof state === "object" && (
              <span data-kind-count="" className="min-w-3 text-center tabular-nums">
                {state.count}
              </span>
            )}
            {state === "searching" && <span className={cn("h-2 w-3 rounded", slow && "bg-muted-foreground/20 motion-safe:animate-pulse")} />}
          </button>
        );
      })}
    </div>
  );
}
