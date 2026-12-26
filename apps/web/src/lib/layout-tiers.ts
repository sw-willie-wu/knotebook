import { useSyncExternalStore } from "react";

/**
 * Phone = Tailwind `sm` (640px), overlay = `xl` (1280px). Query strings use the form Tailwind
 * emits (`not all and (min-width: …)`), not range syntax, so CSS and JS classify the same width
 * identically on older browsers. JS imports these constants/hooks; don't write matchMedia(...)
 * elsewhere.
 */
export const PHONE_QUERY = "not all and (min-width: 40rem)";
export const OVERLAY_QUERY = "not all and (min-width: 80rem)";
export const NO_HOVER_QUERY = "(hover: none)";
export const COARSE_POINTER_QUERY = "(pointer: coarse)";
/** Heading outline only: below Tailwind `md` it uses the bubble + bottom sheet instead of the rail; not a layout tier. */
export const OUTLINE_COMPACT_QUERY = "not all and (min-width: 48rem)";

function matches(query: string): boolean {
  return typeof window !== "undefined" && typeof window.matchMedia === "function" && window.matchMedia(query).matches;
}

export function isPhone(): boolean {
  return matches(PHONE_QUERY);
}

export function isOverlay(): boolean {
  return matches(OVERLAY_QUERY);
}

export function isOutlineCompact(): boolean {
  return matches(OUTLINE_COMPACT_QUERY);
}

export function isNoHover(): boolean {
  return matches(NO_HOVER_QUERY);
}

/** Touch screen as the main input: no hover, or a coarse pointer. */
export function isTouch(): boolean {
  return matches(NO_HOVER_QUERY) || matches(COARSE_POINTER_QUERY);
}

function subscribeTo(query: string) {
  return (onChange: () => void): (() => void) => {
    if (typeof window === "undefined" || typeof window.matchMedia !== "function") return () => {};
    const mql = window.matchMedia(query);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  };
}

export function isCoarsePointer(): boolean {
  return matches(COARSE_POINTER_QUERY);
}

const subscribeCoarsePointer = subscribeTo(COARSE_POINTER_QUERY);

/** Window resizes plus a pointer-type change, for snapshots that read the window size as well as a query. */
export function subscribeViewport(onChange: () => void): () => void {
  if (typeof window === "undefined") return () => {};
  window.addEventListener("resize", onChange);
  const unsubscribePointer = subscribeCoarsePointer(onChange);
  return () => {
    window.removeEventListener("resize", onChange);
    unsubscribePointer();
  };
}

const subscribePhone = subscribeTo(PHONE_QUERY);
const subscribeOverlay = subscribeTo(OVERLAY_QUERY);
const subscribeOutlineCompact = subscribeTo(OUTLINE_COMPACT_QUERY);
const subscribeNoHover = subscribeTo(NO_HOVER_QUERY);

export function useIsPhone(): boolean {
  return useSyncExternalStore(subscribePhone, isPhone, () => false);
}

export function useIsOverlay(): boolean {
  return useSyncExternalStore(subscribeOverlay, isOverlay, () => false);
}

export function useIsOutlineCompact(): boolean {
  return useSyncExternalStore(subscribeOutlineCompact, isOutlineCompact, () => false);
}

export function useNoHover(): boolean {
  return useSyncExternalStore(subscribeNoHover, isNoHover, () => false);
}
