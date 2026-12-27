import type { ReactNode } from "react";
import { useNoteOpener } from "@/components/split/use-note-opener";
import { NoteOpenerContext } from "@/lib/note-navigation-context";

/** What the compare view's code registers with the shell while `?pane=` is open. */
export function NoteOpenerHost({ shown = true, children }: { shown?: boolean; children: ReactNode }) {
  return <NoteOpenerContext.Provider value={useNoteOpener(shown)}>{children}</NoteOpenerContext.Provider>;
}
