import { useMemo } from "react";
import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import { canonicalNotePath, parseSearchTerms, SEARCH_LIMIT_MAX, type AddLinkReferenceResultDto, type NoteReferenceDto, type ReferenceKind } from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import { ApiFail } from "@/api/client";
import { fetchNoteSearch } from "@/api/search";
import { spaceItemFileUrl } from "@/api/space-items";
import type { NoteCandidate, ReferencesOwner } from "@/components/references/owner";
import { useChatHolder } from "@/lib/chat-holder";
import type { OpenChatState } from "@/lib/note-page-controls";
import { createPrecheckCtxProvider } from "@/uploads/precheck";
import { useAddConversationReferencesMutation, useConversationReferencesQuery, useRemoveConversationReferenceMutation } from "./chat-api";

const CHAT_KINDS: readonly ReferenceKind[] = ["note"];

// Only notes can be added to a conversation; the link form and the upload are never shown for it.
const notesOnly = () => new ApiFail(400, "invalid_body", "A conversation takes only notes");

function useNoLinks() {
  return useMutation<AddLinkReferenceResultDto, ApiFail, { url: string; title: string | null }>({ mutationFn: () => Promise.reject(notesOnly()) });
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

  return {
    key: conversationId,
    kinds: CHAT_KINDS,
    space: null,
    list,
    remove,
    useAdd: () => useAddConversationReferencesMutation(uid, conversationId),
    useAddLink: useNoLinks,
    upload: { send: () => Promise.reject(notesOnly()), onUploaded: () => {}, precheckCtx },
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
  };
}
