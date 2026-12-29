import { lazy, useRef } from "react";
import { chatShown, useChatStatus } from "@/api/ai-chat-status";
import { SidebarLazyBoundary } from "@/components/sidebar/SidebarLazyBoundary";
import { useChatHolder } from "@/lib/chat-holder";
import { useEditSuggestions } from "./edits-api";
import type { EditSuggestionsLayerProps } from "./EditSuggestionsLayer";

const Layer = lazy(() => import("./EditSuggestionsLayer").then((m) => ({ default: m.EditSuggestionsLayer })));

/** Sole entry to the suggestions drawn in the note: a note without any never fetches that chunk. */
export function EditSuggestionsLazy({ enabled: editable, ...props }: Omit<EditSuggestionsLayerProps, "suggestions"> & { enabled: boolean }) {
  // The shell's chat status query, which it keeps current: opening a note must not add a request.
  const status = useChatStatus(useChatHolder().userId, { refetchOnMount: false, retryOnMount: false }).data;
  const enabled = editable && status?.edits === true && chatShown(status);
  const shownFor = useRef<string | null>(null);
  // Once suggestions are shown, turning chat off doesn't end the reading: applying and dropping still work, and what was decided has to go away.
  const { data } = useEditSuggestions(props.noteId, enabled || (editable && shownFor.current === props.noteId));
  if (enabled && data !== undefined && data.length > 0) shownFor.current = props.noteId;
  // A disabled query still returns what it read before. An empty list doesn't take the layer away: the list leaves out what is being
  // written, and the layer still has the rest of those places to send. For the same reason it stays when chat is turned off meanwhile.
  if (!editable || data === undefined || shownFor.current !== props.noteId) return null;
  return (
    <SidebarLazyBoundary chunk="editSuggestions" fallback={null} errorClassName="p-2">
      <Layer key={props.noteId} {...props} suggestions={data} />
    </SidebarLazyBoundary>
  );
}
