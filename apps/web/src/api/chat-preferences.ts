import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { ChatStatusDto, ChatWriteChoice, ChatWriteMode, ChatWritingDto } from "@knotebook/shared";
import { chatKeys } from "./ai-chat-status";
import { api, type ApiFail } from "./client";

interface ChatPreferences {
  referencesOnlyByDefault: boolean;
  writing?: ChatWritingDto;
}

export interface ChatWritingChange {
  writeMode?: ChatWriteMode;
  newOwnNote?: ChatWriteChoice;
  newGroupNote?: ChatWriteChoice;
}

function usePreferenceMutation<V>(userId: string, toBody: (variables: V) => Record<string, unknown>) {
  const queryClient = useQueryClient();
  return useMutation<ChatPreferences, ApiFail, V>({
    // One after another, or two quick changes could reach the server in the wrong order.
    scope: { id: "chat-preferences" },
    mutationFn: (variables) =>
      api<ChatPreferences>("/api/ai/chat/preferences", {
        method: "PATCH",
        body: JSON.stringify(toBody(variables)),
      }),
    onSuccess: async ({ referencesOnlyByDefault, writing }) => {
      const queryKey = chatKeys.status(userId);
      // A read under way since before the save would bring the old value back.
      await queryClient.cancelQueries({ queryKey });
      queryClient.setQueryData<ChatStatusDto>(queryKey, (old) => {
        if (old === undefined) return old;
        const withWriting = writing === undefined ? old : { ...old, writing };
        if (referencesOnlyByDefault === undefined) return withWriting;
        const { referencesOnlyByDefault: _before, ...rest } = withWriting;
        return referencesOnlyByDefault ? { ...rest, referencesOnlyByDefault } : rest;
      });
    },
  });
}

export function useUpdateChatPreferences(userId: string) {
  return usePreferenceMutation<{ referencesOnlyByDefault: boolean }>(userId, ({ referencesOnlyByDefault }) => ({
    references_only_by_default: referencesOnlyByDefault,
  }));
}

export function useUpdateChatWriting(userId: string) {
  return usePreferenceMutation<ChatWritingChange>(userId, ({ writeMode, newOwnNote, newGroupNote }) => ({
    ...(writeMode !== undefined && { write_mode: writeMode }),
    ...(newOwnNote !== undefined && { new_own_note: newOwnNote }),
    ...(newGroupNote !== undefined && { new_group_note: newGroupNote }),
  }));
}
