import { useMutation, useMutationState, useQueryClient, type MutationKey } from "@tanstack/react-query";
import type { ChatStatusDto, ChatWriteChoice, ChatWriteMode, ChatWritingDto, UserDto } from "@knotebook/shared";
import { SESSION_QUERY_KEY } from "@/auth/useSession";
import { chatKeys } from "./ai-chat-status";
import { api, ApiFail } from "./client";

interface ChatPreferences {
  referencesOnlyByDefault: boolean;
  writing?: ChatWritingDto;
}

export interface ChatWritingChange {
  writeMode?: ChatWriteMode;
  newOwnNote?: ChatWriteChoice;
  newGroupNote?: ChatWriteChoice;
  editOwnNote?: ChatWriteChoice;
  editSharedNote?: ChatWriteChoice;
}

function usePreferenceMutation<V>(userId: string, toBody: (variables: V) => Record<string, unknown>, mutationKey?: MutationKey) {
  const queryClient = useQueryClient();
  return useMutation<ChatPreferences, ApiFail, V>({
    mutationKey,
    // One after another, or two quick changes could reach the server in the wrong order.
    scope: { id: "chat-preferences" },
    mutationFn: (variables) => {
      // A save can wait until after someone else signed in here; it would then change their setting.
      const user = queryClient.getQueryData<UserDto | null>(SESSION_QUERY_KEY);
      if (user !== undefined && user?.id !== userId) return Promise.reject(new ApiFail(401, "unauthorized", "Signed out"));
      return api<ChatPreferences>("/api/ai/chat/preferences", {
        method: "PATCH",
        body: JSON.stringify(toBody(variables)),
      });
    },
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
    // A save whose answer got lost may have been stored. Not returned: the next save would wait for this read.
    onError: () => {
      void queryClient.invalidateQueries({ queryKey: chatKeys.status(userId) });
    },
  });
}

export function useUpdateChatPreferences(userId: string) {
  return usePreferenceMutation<{ referencesOnlyByDefault: boolean }>(userId, ({ referencesOnlyByDefault }) => ({
    references_only_by_default: referencesOnlyByDefault,
  }));
}

/** `unsaved` holds what is chosen but not saved yet and wins over the server's values. `failed` is true while the latest save of any field is one that failed; `lastFailedId` changes with every failure. */
export function useUpdateChatWriting(userId: string) {
  const mutationKey = ["chat-writing", userId];
  const { mutate } = usePreferenceMutation<ChatWritingChange>(
    userId,
    ({ writeMode, newOwnNote, newGroupNote, editOwnNote, editSharedNote }) => ({
      ...(writeMode !== undefined && { write_mode: writeMode }),
      ...(newOwnNote !== undefined && { new_own_note: newOwnNote }),
      ...(newGroupNote !== undefined && { new_group_note: newGroupNote }),
      ...(editOwnNote !== undefined && { edit_own_note: editOwnNote }),
      ...(editSharedNote !== undefined && { edit_shared_note: editSharedNote }),
    }),
    mutationKey,
  );
  // `useMutation` itself reports only the newest save, whatever field it was for.
  const saves = useMutationState({
    filters: { mutationKey },
    select: ({ mutationId, state }) => ({ id: mutationId, change: state.variables as ChatWritingChange, status: state.status }),
  });
  const unsaved: ChatWritingChange = {};
  const latest = new Map<string, string>();
  let lastFailedId: number | undefined;
  for (const { id, change, status } of saves) {
    if (status === "pending") Object.assign(unsaved, change);
    if (status === "error") lastFailedId = id;
    for (const field of Object.keys(change)) latest.set(field, status);
  }
  return { save: mutate, unsaved, failed: [...latest.values()].includes("error"), lastFailedId };
}
