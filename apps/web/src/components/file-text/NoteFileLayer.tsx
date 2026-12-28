import { useCallback, useEffect, useMemo, useSyncExternalStore } from "react";
import { createPortal } from "react-dom";
import { useQuery } from "@tanstack/react-query";
import { FILE_TEXT_STATES_MAX_IDS, fetchNoteFileTextStates, fileTextStatesKey } from "@/api/file-text-states";
import { slotsOf, subscribeFileTextSlots, type FileTextSlot } from "@/collab/file-text-slots";
import { FilePreviewLayer } from "@/components/file-preview/FilePreviewLayer";
import { FileTextMark } from "./FileTextMark";
import { FileTextWatch } from "./FileTextWatch";

const uploadIdsOf = (slots: readonly FileTextSlot[]) => [...new Set(slots.map((slot) => slot.id))].sort();

/** Its own component, so a poll doesn't re-render the editor. */
export function NoteFileLayer({ editor, noteId, container, pendingFor }: { editor: object; noteId: string; container: HTMLElement | null; pendingFor?: string }) {
  const slots = useSyncExternalStore(
    useCallback((listener: () => void) => subscribeFileTextSlots(editor, listener), [editor]),
    () => slotsOf(editor),
  );
  // As one string, so an edit that only re-creates a block's node view counts as no change.
  const idList = uploadIdsOf(slots).join(",");
  const { data, isError, refetch } = useQuery({
    queryKey: fileTextStatesKey(noteId),
    queryFn: ({ signal }) => fetchNoteFileTextStates(noteId, uploadIdsOf(slotsOf(editor)), signal),
    enabled: idList !== "",
    retry: false,
  });

  // Not on the error: a request that keeps failing is repeated by the watch, with its growing delay.
  useEffect(() => {
    if (data === undefined || idList === "") return;
    if (idList.split(",").some((id) => !data.asked.includes(id))) void refetch();
  }, [idList, data, refetch]);

  const textStates = useMemo(() => new Map(Object.entries(data?.states ?? {})), [data]);
  const files = useMemo(() => [...new Map(slots.map(({ id, name }) => [id, { id, name, state: textStates.get(id) }])).values()], [slots, textStates]);

  return (
    <>
      <FilePreviewLayer container={container} pendingFor={pendingFor} textStates={textStates} />
      {slots.map((slot) => createPortal(<FileTextMark state={textStates.get(slot.id)} />, slot.el, slot.key))}
      <FileTextWatch
        files={files}
        refetch={refetch}
        unanswered={isError}
        minIntervalMs={Math.ceil(files.length / FILE_TEXT_STATES_MAX_IDS) * 3000}
      />
    </>
  );
}
