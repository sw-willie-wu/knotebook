import { useCallback, useSyncExternalStore } from "react";
import type { ReferenceKind } from "@knotebook/shared";

const storageKey = (kind: ReferenceKind) => `references.collapsed.${kind}`;

// Only a failed write lands here: where `getItem` works but `setItem` throws (Safari private mode, a full quota), reading storage
// first would undo every toggle.
const overlay = new Map<ReferenceKind, boolean>();
const listeners = new Set<() => void>();

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function isCategoryCollapsed(kind: ReferenceKind): boolean {
  const memory = overlay.get(kind);
  if (memory !== undefined) return memory;
  try {
    return window.localStorage.getItem(storageKey(kind)) === "1";
  } catch {
    return false;
  }
}

export function setCategoryCollapsed(kind: ReferenceKind, collapsed: boolean): void {
  try {
    if (collapsed) window.localStorage.setItem(storageKey(kind), "1");
    else window.localStorage.removeItem(storageKey(kind));
    overlay.delete(kind);
  } catch {
    overlay.set(kind, collapsed);
  }
  for (const listener of [...listeners]) listener();
}

export function useCategoryCollapsed(kind: ReferenceKind): [collapsed: boolean, toggle: () => void, set: (collapsed: boolean) => void] {
  const collapsed = useSyncExternalStore(subscribe, () => isCategoryCollapsed(kind), () => false);
  const toggle = useCallback(() => setCategoryCollapsed(kind, !isCategoryCollapsed(kind)), [kind]);
  const set = useCallback((next: boolean) => setCategoryCollapsed(kind, next), [kind]);
  return [collapsed, toggle, set];
}

/** @internal tests only. */
export function __resetCollapseStateForTests(): void {
  overlay.clear();
}
