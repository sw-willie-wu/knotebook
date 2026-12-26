import { useSyncExternalStore } from "react";
import { isCoarsePointer, isPhone, subscribeViewport } from "@/lib/layout-tiers";
import { isCompareOffered } from "@/lib/split-offer";

// `isPhone()` as well as the width: the shell's wrappers use `max-sm:contents`, which follows the same query, and the two must never disagree.
function compareOffered(): boolean {
  return !isPhone() && isCompareOffered({ width: window.innerWidth, height: window.innerHeight, coarsePointer: isCoarsePointer() });
}

export function useCompareOffered(): boolean {
  return useSyncExternalStore(subscribeViewport, compareOffered, () => false);
}
