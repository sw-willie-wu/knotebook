import { useInfiniteQuery, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type {
  AddLinkReferenceResultDto,
  NoteReferenceDto,
  NoteReferencesDto,
  ReferenceEventsPageDto,
  SpaceFileUploadResultDto,
} from "@knotebook/shared";
import type { NoteCandidate } from "@/components/references/owner";
import { xhrUpload } from "@/uploads/xhr-upload";
import { useChatQueryRetry } from "./ai-chat-status";
import { api, type ApiFail } from "./client";

export type ReferenceTargetBody = { kind: "note"; noteId: string } | { kind: "item"; itemId: string };

/** Events and candidates live under this key, so invalidating it refreshes all three. */
export const referencesKey = (noteId: string) => ["references", noteId] as const;
export const referenceEventsKey = (noteId: string) => [...referencesKey(noteId), "events"] as const;
/** The server's maximum page; the list has no paging. */
export const CANDIDATE_LIMIT = 50;
export const candidatesKey = (noteId: string, q: string) => [...referencesKey(noteId), "candidates", q] as const;

const base = (noteId: string) => `/api/notes/${encodeURIComponent(noteId)}/references`;

export function useNoteReferences(noteId: string | null, enabled: boolean) {
  const retry = useChatQueryRetry();
  return useQuery<NoteReferencesDto, ApiFail>({
    queryKey: referencesKey(noteId ?? ""),
    queryFn: ({ signal }) => api<NoteReferencesDto>(base(noteId!), { signal }),
    enabled: enabled && noteId !== null,
    retry,
  });
}

function useInvalidateReferences(noteId: string) {
  const queryClient = useQueryClient();
  return () => queryClient.invalidateQueries({ queryKey: referencesKey(noteId) });
}

export function useAddReferences(noteId: string) {
  const invalidate = useInvalidateReferences(noteId);
  return useMutation<{ references: NoteReferenceDto[] }, ApiFail, ReferenceTargetBody[]>({
    mutationFn: (targets) => api(base(noteId), { method: "POST", body: JSON.stringify({ targets }) }),
    onSuccess: invalidate,
  });
}

export function useRemoveReference(noteId: string) {
  const invalidate = useInvalidateReferences(noteId);
  return useMutation<void, ApiFail, string>({
    mutationFn: (refId) => api(`${base(noteId)}/${encodeURIComponent(refId)}`, { method: "DELETE" }),
    onSuccess: invalidate,
  });
}

export function useAddLinkReference(noteId: string) {
  const queryClient = useQueryClient();
  const invalidate = useInvalidateReferences(noteId);
  return useMutation<AddLinkReferenceResultDto, ApiFail, { url: string; title: string | null }>({
    mutationFn: (body) => api(`${base(noteId)}/links`, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: async () => {
      await invalidate();
      // A new address also lands in the space's library.
      await queryClient.invalidateQueries({ queryKey: ["space-items"] });
    },
  });
}

export function uploadReferenceFile(
  noteId: string,
  file: File,
  onProgress: (loaded: number, total: number) => void,
  signal?: AbortSignal,
): Promise<SpaceFileUploadResultDto> {
  const form = new FormData();
  form.append("file", file);
  return xhrUpload<SpaceFileUploadResultDto>(`${base(noteId)}/files`, form, { onProgress, signal });
}

export function fetchReferenceCandidates(noteId: string, q: string, signal: AbortSignal): Promise<NoteCandidate[]> {
  const params = new URLSearchParams();
  if (q !== "") params.set("q", q);
  params.set("limit", String(CANDIDATE_LIMIT));
  const qs = params.toString();
  return api<{ notes: NoteCandidate[] }>(`${base(noteId)}/candidates${qs === "" ? "" : `?${qs}`}`, { signal }).then((body) => body.notes);
}

export function useReferenceEvents(noteId: string, enabled: boolean) {
  return useInfiniteQuery({
    queryKey: referenceEventsKey(noteId),
    queryFn: ({ pageParam, signal }) => {
      const qs = pageParam === null ? "" : `?cursor=${encodeURIComponent(pageParam)}`;
      return api<ReferenceEventsPageDto>(`${base(noteId)}/events${qs}`, { signal });
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled,
  });
}
