import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { useNoteReferences } from "@/api/references";
import { spaceRefOf, type SpaceRef } from "@/api/space-items";
import { PHONE_QUERY, isPhone } from "@/lib/layout-tiers";

// Without a provider it returns a no-op default (`enabled: false`), so every entry point renders only when `enabled`.

export type ReferencesMode = "panel" | "sheet";
export type ReferencesView = "list" | "log";

export interface ReferencesContextValue {
  enabled: boolean;
  noteId: string | null;
  /** The note's space, null until the references load. */
  space: SpaceRef | null;
  /** The size of a list the provider reads itself; without it, `noteId`'s references are counted. */
  count?: number;
  mode: ReferencesMode | null;
  panelOpen: boolean;
  view: ReferencesView;
  open(): void;
  close(): void;
  showLog(): void;
  showList(): void;
}

const noop = () => {};
export const NOOP_REFERENCES: ReferencesContextValue = {
  enabled: false,
  noteId: null,
  space: null,
  mode: null,
  panelOpen: false,
  view: "list",
  open: noop,
  close: noop,
  showLog: noop,
  showList: noop,
};

const ReferencesContext = createContext<ReferencesContextValue>(NOOP_REFERENCES);

export function useReferences(): ReferencesContextValue {
  return useContext(ReferencesContext);
}

export function ReferencesProvider({ value, children }: { value: ReferencesContextValue; children: ReactNode }) {
  return <ReferencesContext.Provider value={value}>{children}</ReferencesContext.Provider>;
}

export function useReferencesController({
  noteId,
  enabled,
  onOpen,
}: {
  noteId: string | null;
  enabled: boolean;
  /** Called before opening; NotePage closes the other right-hand panels here so only one is open. */
  onOpen?: () => void;
}): ReferencesContextValue {
  const onOpenRef = useRef(onOpen);
  useEffect(() => {
    onOpenRef.current = onOpen;
  });
  const [mode, setMode] = useState<ReferencesMode | null>(null);
  const [view, setView] = useState<ReferencesView>("list");
  const [forNote, setForNote] = useState(noteId);

  // The panel stays open across a note change and shows the new note's list; the full-page sheet closes.
  if (forNote !== noteId) {
    setForNote(noteId);
    if (mode === "sheet") setMode(null);
    setView("list");
  }

  const active = enabled && noteId !== null;
  const references = useNoteReferences(noteId, active);
  const space = useMemo(() => (references.data?.space === undefined ? null : spaceRefOf(references.data.space)), [references.data]);

  // `noteId === null` is NotePage's note-change transition, not a loss of access: keep the panel for the next note.
  useEffect(() => {
    if (active || noteId === null) return;
    setMode(null);
    setView("list");
  }, [active, noteId]);

  useEffect(() => {
    if (mode === null) return;
    const mql = window.matchMedia(PHONE_QUERY);
    const onChange = () => setMode(null);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [mode]);

  const open = useCallback(() => {
    if (!active) return;
    onOpenRef.current?.();
    setMode(isPhone() ? "sheet" : "panel");
  }, [active]);
  const close = useCallback(() => {
    setMode(null);
    setView("list");
  }, []);
  const showLog = useCallback(() => setView("log"), []);
  const showList = useCallback(() => setView("list"), []);

  return useMemo<ReferencesContextValue>(
    () => ({
      enabled: active,
      noteId,
      space: active ? space : null,
      mode: active ? mode : null,
      panelOpen: active && mode === "panel",
      view,
      open,
      close,
      showLog,
      showList,
    }),
    [active, noteId, space, mode, view, open, close, showLog, showList],
  );
}
