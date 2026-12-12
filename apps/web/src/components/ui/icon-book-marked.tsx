import type { SVGProps } from "react";

// Apart from `icons-extra.tsx`: the ⋮ menu (first bundle) needs this icon, and importing that file there would move all of it into the first bundle.

/** Adapted from lucide `book-marked` (ISC). */
export function BookMarked(props: SVGProps<SVGSVGElement>) {
  return (
    <svg data-icon="book-marked" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth={2} strokeLinecap="round" strokeLinejoin="round" {...props}>
      <path d="M10 2v8l3-3 3 3V2" />
      <path d="M4 19.5v-15A2.5 2.5 0 0 1 6.5 2H19a1 1 0 0 1 1 1v18a1 1 0 0 1-1 1H6.5a1 1 0 0 1 0-5H20" />
    </svg>
  );
}
