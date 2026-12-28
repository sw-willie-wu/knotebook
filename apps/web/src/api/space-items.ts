import { useInfiniteQuery, useMutation, useQueryClient } from "@tanstack/react-query";
import type {
  NoteSpaceDto,
  SpaceItemReferrersDto,
  SpaceItemsPageDto,
  SpaceLibraryFileUploadResultDto,
  SpaceLibraryLinkAddResultDto,
  SpaceLinkDto,
  TextRetryResponseDto,
} from "@knotebook/shared";
import { xhrUpload } from "@/uploads/xhr-upload";
import { useChatQueryRetry } from "./ai-chat-status";
import { api, type ApiFail } from "./client";

export type SpaceRef = { kind: "user" } | { kind: "group"; groupId: string };

/** A personal space's library has one member, its owner, so `{ kind: "user" }` (`/api/spaces/me`) is right whenever the pickers are shown. */
export function spaceRefOf(space: NoteSpaceDto): SpaceRef {
  return space.kind === "group" ? { kind: "group", groupId: space.id } : { kind: "user" };
}

const spaceBase = (space: SpaceRef) =>
  space.kind === "user" ? "/api/spaces/me/items" : `/api/spaces/groups/${encodeURIComponent(space.groupId)}/items`;
const itemBase = (itemId: string) => `/api/space-items/${encodeURIComponent(itemId)}`;

const spaceKeyPart = (space: SpaceRef) => (space.kind === "user" ? "me" : `group:${space.groupId}`);
export const spaceItemsKey = (space: SpaceRef) => ["space-items", spaceKeyPart(space)] as const;

export interface SpaceItemsQuery {
  kind: "file" | "link";
  q: string;
  type?: string;
  text?: "unread";
  sort: string;
}

/** The download route rejects unknown query parameters, so nothing but `note` may be appended. */
export function spaceItemFileUrl(itemId: string, noteId: string | null): string {
  return `${itemBase(itemId)}/file${noteId ? `?note=${encodeURIComponent(noteId)}` : ""}`;
}

export function useSpaceItems(space: SpaceRef, opts: SpaceItemsQuery, enabled: boolean) {
  const retry = useChatQueryRetry();
  return useInfiniteQuery({
    queryKey: [...spaceItemsKey(space), opts.kind, opts.q, opts.type ?? null, opts.text ?? null, opts.sort] as const,
    queryFn: ({ pageParam, signal }) => {
      const params = new URLSearchParams({ kind: opts.kind, sort: opts.sort });
      if (opts.q !== "") params.set("q", opts.q);
      if (opts.type) params.set("type", opts.type);
      if (opts.text) params.set("text", opts.text);
      if (pageParam !== null) params.set("cursor", pageParam);
      return api<SpaceItemsPageDto>(`${spaceBase(space)}?${params.toString()}`, { signal });
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled,
    retry: (failureCount, error) => retry(failureCount, error as ApiFail),
  });
}

export function uploadLibraryFile(
  space: SpaceRef,
  file: File,
  onProgress: (loaded: number, total: number) => void,
  signal?: AbortSignal,
): Promise<SpaceLibraryFileUploadResultDto> {
  const form = new FormData();
  form.append("file", file);
  return xhrUpload<SpaceLibraryFileUploadResultDto>(`${spaceBase(space)}/files`, form, { onProgress, signal });
}

function useInvalidateLibrary() {
  const queryClient = useQueryClient();
  return async (space?: SpaceRef) => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: space ? spaceItemsKey(space) : ["space-items"] }),
      queryClient.invalidateQueries({ queryKey: ["references"] }),
    ]);
  };
}

export function useAddLibraryLink(space: SpaceRef) {
  const invalidate = useInvalidateLibrary();
  return useMutation<SpaceLibraryLinkAddResultDto, ApiFail, { url: string; title: string | null }>({
    mutationFn: (body) => api(`${spaceBase(space)}/links`, { method: "POST", body: JSON.stringify(body) }),
    onSuccess: () => invalidate(space),
  });
}

// Item ids carry no space, so the two below refresh every library's cached lists.
export function useRenameLink() {
  const invalidate = useInvalidateLibrary();
  return useMutation<{ item: SpaceLinkDto }, ApiFail, { itemId: string; title: string | null }>({
    mutationFn: ({ itemId, title }) => api(itemBase(itemId), { method: "PATCH", body: JSON.stringify({ title }) }),
    onSuccess: () => invalidate(),
  });
}

export function useDeleteSpaceItem() {
  const invalidate = useInvalidateLibrary();
  return useMutation<void, ApiFail, string>({
    mutationFn: (itemId) => api(itemBase(itemId), { method: "DELETE" }),
    onSuccess: () => invalidate(),
  });
}

export function useRetryItemText(space: SpaceRef) {
  const invalidate = useInvalidateLibrary();
  return async (itemId: string): Promise<void> => {
    try {
      await api<TextRetryResponseDto>(`${itemBase(itemId)}/text-retry`, { method: "POST" });
    } catch (err) {
      // The file may have changed since the list was loaded. Not awaited: offline, the list isn't asked for until the connection is back.
      void invalidate(space);
      throw err;
    }
    await invalidate(space);
  };
}

const spaceItemReferrersKey = (itemId: string | null) => ["space-items", "referrers", itemId] as const;

export function useItemReferrers(itemId: string | null, enabled: boolean) {
  return useInfiniteQuery({
    // Under the library prefix so every library write that invalidates `["space-items"]` refreshes an open list too.
    queryKey: [...spaceItemReferrersKey(itemId)] as const,
    queryFn: ({ pageParam, signal }) =>
      api<SpaceItemReferrersDto>(`${itemBase(itemId!)}/referrers${pageParam === null ? "" : `?cursor=${encodeURIComponent(pageParam)}`}`, { signal }),
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor,
    enabled: enabled && itemId !== null,
  });
}
