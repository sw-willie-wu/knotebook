import { lazy, useRef } from "react";
import { SidebarLazyBoundary } from "@/components/sidebar/SidebarLazyBoundary";
import { useEditSuggestions } from "./edits-api";
import type { EditSuggestionsLayerProps } from "./EditSuggestionsLayer";

const Layer = lazy(() => import("./EditSuggestionsLayer").then((m) => ({ default: m.EditSuggestionsLayer })));

/** Sole entry to the suggestions drawn in the note: a note without any never fetches that chunk. */
export function EditSuggestionsLazy({ enabled, ...props }: Omit<EditSuggestionsLayerProps, "suggestions"> & { enabled: boolean }) {
  const { data } = useEditSuggestions(props.noteId, enabled);
  const shownFor = useRef<string | null>(null);
  if (data !== undefined && data.length > 0) shownFor.current = props.noteId;
  // A disabled query still returns what it read before. An empty list doesn't take the layer away: the list leaves out what is being
  // written, and the layer still has the rest of those places to send.
  if (!enabled || data === undefined || shownFor.current !== props.noteId) return null;
  return (
    <SidebarLazyBoundary chunk="editSuggestions" fallback={null} errorClassName="p-2">
      <Layer key={props.noteId} {...props} suggestions={data} />
    </SidebarLazyBoundary>
  );
}
