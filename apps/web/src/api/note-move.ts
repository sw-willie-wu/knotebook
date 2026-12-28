import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import type { NoteDto, NoteTransferResultDto, ReferenceCopiesDto, ShareDto } from "@knotebook/shared";
import { api } from "./client";
import type { PublicLinkDto } from "./public-link";
import { groupStorageKey, STORAGE_USAGE_QUERY_KEY } from "./storage";

function writeMovedNote(queryClient: QueryClient, note: NoteDto): void {
  queryClient.setQueryData(["note", note.id], note);
  void queryClient.invalidateQueries({ queryKey: ["notes"] });
  void queryClient.invalidateQueries({ queryKey: ["note-by-path"] });
  void queryClient.invalidateQueries({ queryKey: ["note-by-group-path"] });
  void queryClient.invalidateQueries({ queryKey: ["backlinks"] });
  // A group to group move keeps the page mounted, so the panel would otherwise keep showing the old space.
  void queryClient.invalidateQueries({ queryKey: ["references", note.id] });
}

/** Writes `['shares']` and `['public-link']` before `['note']`, synchronously: a group note's ShareDialog reads
 * public-link and would flash "public" with the old token. */
export function applyMovedNote(queryClient: QueryClient, noteId: string, note: NoteDto): void {
  queryClient.setQueryData<ShareDto[]>(["shares", noteId], []);
  queryClient.setQueryData<PublicLinkDto>(["public-link", noteId], prev => (prev ? { ...prev, token: null, slug: null } : prev));
  writeMovedNote(queryClient, note);
}

/** Awaits shares and public-link before invalidating note and groups. Call it with `void`; never return it from onError
 * (TanStack would wait, and `retry: 3` delays the error by about 7 s). */
export async function refetchAfterFailure(queryClient: QueryClient, noteId: string): Promise<void> {
  await Promise.all([
    queryClient.invalidateQueries({ queryKey: ["shares", noteId] }),
    queryClient.invalidateQueries({ queryKey: ["public-link", noteId] }),
  ]);
  void queryClient.invalidateQueries({ queryKey: ["note", noteId] });
  void queryClient.invalidateQueries({ queryKey: ["groups"] });
}

/** Copies of files and links land in the target's library, in its list and in its usage. */
export function invalidateReferenceCopies(queryClient: QueryClient, groupId: string | null): void {
  void queryClient.invalidateQueries({ queryKey: ["space-items"] });
  void queryClient.invalidateQueries({ queryKey: groupId === null ? STORAGE_USAGE_QUERY_KEY : groupStorageKey(groupId) });
}

/** The note cache holds plain notes, so what was copied along is taken off the reply first. */
export function splitTransferResult(result: NoteTransferResultDto): { note: NoteDto; referenceCopies: ReferenceCopiesDto | null } {
  const { referenceCopies, ...note } = result;
  return { note, referenceCopies: referenceCopies ?? null };
}

/** Left out unless true: an older server refuses the field. */
const copyReferencesField = (copyReferences: boolean | undefined) => (copyReferences ? { copyReferences: true } : {});

/** `keepHistory` is required: the server treats an omitted flag as "clear", so the UI must always say which. */
type MoveInput = { groupId: string; folderId?: string; keepHistory: boolean; copyReferences?: boolean };

export function useMoveNoteToGroup(noteId: string) {
  const queryClient = useQueryClient();
  return useMutation<NoteTransferResultDto, Error, MoveInput>({
    mutationFn: (input: MoveInput) =>
      api<NoteTransferResultDto>(`/api/notes/${encodeURIComponent(noteId)}/move`, {
        method: "POST",
        body: JSON.stringify({
          groupId: input.groupId,
          ...(input.folderId === undefined ? {} : { folderId: input.folderId }),
          keepHistory: input.keepHistory,
          ...copyReferencesField(input.copyReferences),
        }),
      }),
    onSuccess: (result, input) => {
      const { note, referenceCopies } = splitTransferResult(result);
      applyMovedNote(queryClient, noteId, note);
      if (referenceCopies !== null) invalidateReferenceCopies(queryClient, input.groupId);
    },
    onError: () => {
      void refetchAfterFailure(queryClient, noteId);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["folders"] });
    },
  });
}

type CopyInput = { groupId?: string; folderId?: string; copyReferences?: boolean };

export function useCopyNote(noteId: string) {
  const queryClient = useQueryClient();
  return useMutation<NoteTransferResultDto, Error, CopyInput>({
    mutationFn: (input: CopyInput) =>
      api<NoteTransferResultDto>(`/api/notes/${encodeURIComponent(noteId)}/copy`, {
        method: "POST",
        body: JSON.stringify({
          ...(input.groupId === undefined ? {} : { groupId: input.groupId }),
          ...(input.folderId === undefined ? {} : { folderId: input.folderId }),
          ...copyReferencesField(input.copyReferences),
        }),
      }),
    onSuccess: (result, input) => {
      const { note: copy, referenceCopies } = splitTransferResult(result);
      queryClient.setQueryData(["note", copy.id], copy);
      void queryClient.invalidateQueries({ queryKey: ["notes"] });
      if (referenceCopies !== null) invalidateReferenceCopies(queryClient, input.groupId ?? null);
    },
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: ["folders"] });
    },
  });
}

/** Not `fetchQuery`: it writes the note cache on return, remounting the panel before shares are reconciled (stuck on "private"). */
export function useConfirmNoteStillPersonal(noteId: string) {
  const queryClient = useQueryClient();
  return async (): Promise<boolean> => {
    const latest = await api<NoteDto>(`/api/notes/${encodeURIComponent(noteId)}`);
    if (latest.groupId === null && latest.permissions.moveToGroup) return true;
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["shares", noteId] }),
      queryClient.invalidateQueries({ queryKey: ["public-link", noteId] }),
    ]);
    queryClient.setQueryData(["note", noteId], latest);
    void queryClient.invalidateQueries({ queryKey: ["notes"] });
    void queryClient.invalidateQueries({ queryKey: ["note-by-path"] });
    void queryClient.invalidateQueries({ queryKey: ["note-by-group-path"] });
    void queryClient.invalidateQueries({ queryKey: ["groups"] });
    return false;
  };
}
