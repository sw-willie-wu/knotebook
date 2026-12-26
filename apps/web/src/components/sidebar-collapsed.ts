import { useSyncExternalStore } from "react";

export const SIDEBAR_COLLAPSED_STORAGE_KEY = "sidebar.collapsed";

/** Only the exact string "1" counts: anything else (an old value, a hand edit) is read as not collapsed. */
export function readSidebarCollapsed(): boolean {
  try {
    return window.localStorage.getItem(SIDEBAR_COLLAPSED_STORAGE_KEY) === "1";
  } catch {
    return false;
  }
}

const listeners = new Set<() => void>();
/** Keeps the choice for this session when storage is unwritable. */
let sessionValue: boolean | null = null;

function snapshot(): boolean {
  return sessionValue ?? readSidebarCollapsed();
}

export function writeSidebarCollapsed(collapsed: boolean): void {
  sessionValue = null;
  try {
    if (collapsed) window.localStorage.setItem(SIDEBAR_COLLAPSED_STORAGE_KEY, "1");
    else window.localStorage.removeItem(SIDEBAR_COLLAPSED_STORAGE_KEY);
  } catch {
    sessionValue = collapsed;
  }
  for (const listener of listeners) listener();
}

function onStorage(event: StorageEvent): void {
  if (event.key === null || event.key === SIDEBAR_COLLAPSED_STORAGE_KEY) for (const listener of [...listeners]) listener();
}

function subscribe(onChange: () => void): () => void {
  if (listeners.size === 0) window.addEventListener("storage", onStorage);
  listeners.add(onChange);
  return () => {
    listeners.delete(onChange);
    if (listeners.size === 0) window.removeEventListener("storage", onStorage);
  };
}

export function isSidebarCollapsed(): boolean {
  return snapshot();
}

export function useSidebarCollapsed(): boolean {
  return useSyncExternalStore(subscribe, snapshot, () => false);
}
