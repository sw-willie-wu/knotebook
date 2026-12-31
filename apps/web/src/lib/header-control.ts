import { useCallback, useMemo, useSyncExternalStore, type RefObject } from "react";
import type { NoteHeaderButton } from "@knotebook/shared";

/** Marks a header button whose action the header's ⋮ menu leaves out while the button can be seen. */
export function headerControl(control: NoteHeaderButton): { "data-header-control": NoteHeaderButton } {
  return { "data-header-control": control };
}

const controlsNear = (insideHeader: Element | null) => [...(insideHeader?.closest("header")?.querySelectorAll<HTMLElement>("[data-header-control]") ?? [])];

/** Measured, not derived from the window width: beside a second note or a docked panel the header is narrower than the window suggests. */
export function useShownInHeader(insideHeaderRef: RefObject<Element | null>): ReadonlySet<string> {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const header = insideHeaderRef.current?.closest("header");
      if (!header) return () => {};
      const observer = new ResizeObserver(onChange);
      observer.observe(header);
      // The buttons too: one also makes room when something else in the header grows, which leaves the header's own size alone.
      for (const control of controlsNear(header)) observer.observe(control);
      return () => observer.disconnect();
    },
    [insideHeaderRef],
  );
  const shown = useSyncExternalStore(subscribe, () =>
    controlsNear(insideHeaderRef.current)
      .filter((control) => {
        const rect = control.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      })
      .map((control) => control.dataset.headerControl)
      .join(),
  );
  return useMemo(() => new Set(shown.split(",")), [shown]);
}
