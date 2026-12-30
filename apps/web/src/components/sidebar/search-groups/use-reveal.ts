import { useLayoutEffect, useRef, useState, type RefObject } from "react";
import { flushSync } from "react-dom";
import type { More } from "@/api/search";

const STEP = 20;

export interface Reveal<T> {
  shown: T[];
  /** How many are left to show. */
  rest: number;
  expanded: boolean;
  onMore: () => void;
  onLess: () => void;
  /** The list, its sticky heading, and the button that shows more. */
  boxRef: RefObject<HTMLElement | null>;
  headRef: RefObject<HTMLElement | null>;
  moreRef: RefObject<HTMLButtonElement | null>;
}

/** Shows `base` items, then 20 more at a time, asking for the next page only when the ones at hand run out. */
export function useReveal<T>({ base, items, total, more }: { base: number; items: T[]; total: number; more: More<T> }): Reveal<T> {
  const [steps, setSteps] = useState(0);
  const boxRef = useRef<HTMLElement | null>(null);
  const headRef = useRef<HTMLElement | null>(null);
  const moreRef = useRef<HTMLButtonElement | null>(null);
  const wanted = base + steps * STEP;
  const shown = items.slice(0, wanted);
  // The total is from the first page and the notes may have changed since; only the cursor says whether there are more.
  const rest = more.hasMore || items.length > shown.length ? Math.max(1, total - shown.length) : 0;
  const askedRef = useRef(false);
  useLayoutEffect(() => {
    if (rest > 0 || !askedRef.current) return;
    askedRef.current = false;
    // The button that was pressed is gone and took the focus with it.
    if (document.activeElement === null || document.activeElement === document.body) headRef.current?.querySelector("button")?.focus({ preventScroll: true });
  }, [rest]);
  return {
    shown,
    rest,
    expanded: steps > 0,
    onMore: () => {
      if (more.fetching) return;
      askedRef.current = true;
      // The last page asked for brought nothing: ask again for what is still wanted.
      const next = more.trouble !== null && items.length < wanted ? wanted : wanted + STEP;
      if (next !== wanted) setSteps(steps + 1);
      if (items.length < next && more.hasMore) more.fetchMore();
    },
    onLess: () => {
      askedRef.current = false;
      flushSync(() => setSteps(0));
      const box = boxRef.current;
      const head = headRef.current;
      // Above its stuck heading, the start of the list is out of view.
      if (box !== null && head !== null && box.getBoundingClientRect().top < head.getBoundingClientRect().top) box.scrollIntoView({ block: "start" });
      moreRef.current?.focus({ preventScroll: true });
    },
    boxRef,
    headRef,
    moreRef,
  };
}
