import { useMemo } from "react";
import { useQueryClient } from "@tanstack/react-query";
import type { ReferenceKind } from "@knotebook/shared";
import { useGroups } from "@/api/groups";
import { useNote } from "@/api/notes";
import {
  CANDIDATE_LIMIT,
  candidatesKey,
  fetchReferenceCandidates,
  referencesKey,
  uploadReferenceFile,
  useAddLinkReference,
  useAddReferences,
  useNoteReferences,
  useRemoveReference,
} from "@/api/references";
import { spaceItemFileUrl } from "@/api/space-items";
import { useSession } from "@/auth/useSession";
import { useReferences } from "@/lib/references-context";
import { createPrecheckCtxProvider } from "@/uploads/precheck";
import type { ReferencesOwner } from "./owner";

const NOTE_KINDS: readonly ReferenceKind[] = ["note", "file", "link"];

export function useNoteReferencesOwner(): ReferencesOwner {
  const { noteId, space } = useReferences();
  const queryClient = useQueryClient();
  const groupId = space?.kind === "group" ? space.groupId : null;
  // Usage is read only where the person sees it elsewhere: the owner of a personal note, a group's managers. Anyone else would be
  // judged against their own space's numbers.
  const note = useNote(noteId ?? "", { enabled: noteId !== null }).data;
  const { user } = useSession();
  const groups = useGroups().data;
  const canViewUsage =
    note !== undefined && (groupId === null ? note.ownerId === user?.id : groups?.find((g) => g.id === groupId)?.canManageGroup === true);
  const precheckCtx = useMemo(() => createPrecheckCtxProvider(queryClient, { groupId, canViewUsage }), [queryClient, groupId, canViewUsage]);
  const list = useNoteReferences(noteId, noteId !== null);
  const remove = useRemoveReference(noteId ?? "");
  const id = noteId ?? "";
  return {
    key: id,
    kinds: NOTE_KINDS,
    space,
    list,
    remove,
    useAdd: () => useAddReferences(id),
    useAddLink: () => useAddLinkReference(id),
    upload: {
      send: (file, onProgress, signal) => uploadReferenceFile(id, file, onProgress, signal),
      onUploaded: () => {
        if (noteId === null) return;
        void queryClient.invalidateQueries({ queryKey: referencesKey(noteId) });
        void queryClient.invalidateQueries({ queryKey: ["space-items"] });
      },
      precheckCtx,
    },
    noteCandidates: {
      queryKey: (q) => candidatesKey(id, q),
      fetch: (q, signal) => fetchReferenceCandidates(id, q, signal),
      limit: CANDIDATE_LIMIT,
      needsQuery: false,
    },
    fileHref: (itemId) => spaceItemFileUrl(itemId, noteId),
    pendingFor: noteId,
    fileEmptyHint: true,
  };
}
