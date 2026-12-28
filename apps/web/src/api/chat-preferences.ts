import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ChatStatusDto } from "@knotebook/shared";
import { chatKeys } from "./ai-chat-status";
import { api, type ApiFail } from "./client";

interface ChatPreferences {
  referencesOnlyByDefault: boolean;
}

export function useUpdateChatPreferences(userId: string) {
  const queryClient = useQueryClient();
  return useMutation<ChatPreferences, ApiFail, ChatPreferences>({
    mutationFn: ({ referencesOnlyByDefault }) =>
      api<ChatPreferences>("/api/ai/chat/preferences", { method: "PATCH", body: JSON.stringify({ references_only_by_default: referencesOnlyByDefault }) }),
    onSuccess: async ({ referencesOnlyByDefault }) => {
      const queryKey = chatKeys.status(userId);
      // A read under way since before the save would bring the old value back.
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData<ChatStatusDto>(queryKey, (old) => {
        if (old === undefined) return old;
        const { referencesOnlyByDefault: _before, ...rest } = old;
        return referencesOnlyByDefault ? { ...rest, referencesOnlyByDefault } : rest;
      });
    },
  });
}
