import { useCallback, useSyncExternalStore, type RefObject } from "react";

/** Header buttons that a container query hides in a narrow header, and that the header's ⋮ menu then offers instead. */
export type HeaderControl = "favorite" | "width";

export function headerControl(control: HeaderControl): { "data-header-control": HeaderControl } {
  return { "data-header-control": control };
}

/** Measured, not derived from the window width: beside a second note or a docked panel the header is narrower than the window suggests. */
export function useShownInHeader(control: HeaderControl, insideHeaderRef: RefObject<Element | null>): boolean {
  const subscribe = useCallback(
    (onChange: () => void) => {
      const header = insideHeaderRef.current?.closest("header");
      if (!header) return () => {};
      const observer = new ResizeObserver(onChange);
      observer.observe(header);
      return () => observer.disconnect();
    },
    [insideHeaderRef],
  );
  return useSyncExternalStore(subscribe, () => {
    const rect = insideHeaderRef.current?.closest("header")?.querySelector(`[data-header-control="${control}"]`)?.getBoundingClientRect();
    return rect !== undefined && rect.width > 0 && rect.height > 0;
  });
}
