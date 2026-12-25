import { useMemo } from "react";
import { useMutation, useQueryClient, type QueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import {
  canonicalNotePath,
  parseSearchTerms,
  SEARCH_LIMIT_MAX,
  type AddLinkReferenceResultDto,
  type NoteReferenceDto,
  type ReferenceKind,
  type SpaceLibraryLinkAddResultDto,
} from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import { api, ApiFail } from "@/api/client";
import { fetchNoteSearch } from "@/api/search";
import { spaceItemFileUrl, uploadLibraryFile, type SpaceRef } from "@/api/space-items";
import type { NoteCandidate, ReferencesOwner } from "@/components/references/owner";
import { useChatHolder } from "@/lib/chat-holder";
import type { OpenChatState } from "@/lib/note-page-controls";
import { createPrecheckCtxProvider } from "@/uploads/precheck";
import { addConversationReferences, useAddConversationReferencesMutation, useConversationReferencesQuery, useRemoveConversationReferenceMutation } from "./chat-api";

const CHAT_KINDS: readonly ReferenceKind[] = ["note", "file", "link"];
// The server takes only items of the asker's personal library as a conversation's files and links.
const PERSONAL_SPACE: SpaceRef = { kind: "user" };

const notAdded = (err: unknown) =>
  new ApiFail(err instanceof ApiFail ? err.status : 0, "chat_reference_not_added", "The item was saved in the library but not added to the conversation");

/** The second step of an upload or a new link: the item is already in the person's library, whatever happens here. */
async function addItemToConversation(queryClient: QueryClient, userId: string, conversationId: string, itemId: string): Promise<NoteReferenceDto[]> {
  let references: NoteReferenceDto[];
  try {
    references = await addConversationReferences(conversationId, [{ kind: "item", itemId }]);
  } catch (err) {
    throw notAdded(err);
  }
  queryClient.setQueryData(chatKeys.references(userId, conversationId), references);
  return references;
}

function useAddConversationLink(userId: string, conversationId: string) {
  const queryClient = useQueryClient();
  return useMutation<AddLinkReferenceResultDto, ApiFail, { url: string; title: string | null }>({
    mutationFn: async ({ url, title }) => {
      const added = await api<SpaceLibraryLinkAddResultDto>("/api/spaces/me/items/links", { method: "POST", body: JSON.stringify({ url, title }) });
      const references = await addItemToConversation(queryClient, userId, conversationId, added.item.id);
      const reference = references.find((r): r is AddLinkReferenceResultDto["reference"] => r.accessible && r.kind === "link" && r.itemId === added.item.id);
      if (reference === undefined) throw notAdded(null);
      // The shared "already referenced" sentence speaks of a note; a link already in this conversation is told as a reused address instead.
      return { reference, created: added.created, alreadyReferenced: false };
    },
    onSuccess: () =>
      Promise.all([
        queryClient.invalidateQueries({ queryKey: chatKeys.references(userId, conversationId) }),
        queryClient.invalidateQueries({ queryKey: ["space-items"] }),
      ]),
  });
}

export function useChatReferencesOwner(conversationId: string): ReferencesOwner {
  const { t } = useTranslation();
  const { userId } = useChatHolder();
  const uid = userId ?? "";
  const queryClient = useQueryClient();
  const references = useConversationReferencesQuery(uid, conversationId, { enabled: userId !== null });
  const remove = useRemoveConversationReferenceMutation(uid, conversationId);
  const precheckCtx = useMemo(() => createPrecheckCtxProvider(queryClient, { groupId: null, canViewUsage: true }), [queryClient]);
  const list = useMemo(
    () => ({
      data: references.data === undefined ? undefined : { references: references.data, canEdit: true, isLibraryMember: true },
      isError: references.isError,
    }),
    [references.data, references.isError],
  );
  const categoryNotes = useMemo(() => ({ file: t("chat.references.filesNote"), link: t("chat.references.linksNote") }), [t]);

  return {
    key: conversationId,
    kinds: CHAT_KINDS,
    space: PERSONAL_SPACE,
    list,
    remove,
    useAdd: () => useAddConversationReferencesMutation(uid, conversationId),
    useAddLink: () => useAddConversationLink(uid, conversationId),
    upload: {
      send: async (file, onProgress, signal) => {
        const { item } = await uploadLibraryFile(PERSONAL_SPACE, file, onProgress, signal);
        // Not aborted with the upload: the file is saved by now, and cancelling the row or leaving this conversation must not leave it saved but not added.
        await addItemToConversation(queryClient, uid, conversationId, item.id);
      },
      onUploaded: () => {
        void queryClient.invalidateQueries({ queryKey: chatKeys.references(uid, conversationId) });
        void queryClient.invalidateQueries({ queryKey: ["space-items"] });
      },
      precheckCtx,
    },
    noteCandidates: {
      queryKey: (q) => chatKeys.noteSearch(uid, conversationId, q),
      fetch: async (q, signal) => {
        // The search route refuses a query with no keyword left or too many keywords; asking would only fail and be retried.
        const terms = parseSearchTerms(q);
        if (terms === null || terms.length === 0) return [];
        const result = await fetchNoteSearch(q, { limit: SEARCH_LIMIT_MAX, match: "all", signal });
        // Read from the cache, not from this render: a search refetched right after an add must already see the added note.
        const current = queryClient.getQueryData<NoteReferenceDto[]>(chatKeys.references(uid, conversationId)) ?? [];
        const referenced = new Set(current.flatMap((r) => (r.accessible && r.kind === "note" ? [r.noteId] : [])));
        return result.hits.map(({ note }): NoteCandidate => ({ id: note.id, title: note.title, path: canonicalNotePath(note), referenced: referenced.has(note.id) }));
      },
      limit: SEARCH_LIMIT_MAX,
      needsQuery: true,
    },
    fileHref: (itemId) => spaceItemFileUrl(itemId, null),
    pendingFor: null,
    pickNotesLabel: t("chat.references.pickNotes"),
    noteLinkState: { openChat: conversationId } satisfies OpenChatState,
    categoryNotes,
  };
}
