import { useMutation, useQueryClient } from "@tanstack/react-query";
import type { PersonalAiActionDto } from "@knotebook/shared";
import { api } from "./client";

export const PERSONAL_AI_ACTIONS_KEY = ["personal-ai-actions"] as const;

/** The user id is in the key because logout doesn't clear the cache and the next account must not see this one's actions. */
export const personalAiActionsKey = (userId: string) => [...PERSONAL_AI_ACTIONS_KEY, userId] as const;

const BASE = "/api/ai/personal-actions";

export function fetchPersonalAiActions(): Promise<PersonalAiActionDto[]> {
  return api<{ actions: PersonalAiActionDto[] }>(BASE).then((body) => body.actions);
}

export interface PersonalAiActionInput {
  name: string;
  instruction: string;
}

/** Invalidates on failure too: a 409 (limit, name taken) means the cached list no longer matches the server. */
function useInvalidatingMutation<TVars, TData>(mutationFn: (vars: TVars) => Promise<TData>) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn,
    onSettled: () => queryClient.invalidateQueries({ queryKey: PERSONAL_AI_ACTIONS_KEY }),
  });
}

export function useCreatePersonalAiAction() {
  return useInvalidatingMutation((body: PersonalAiActionInput) =>
    api<PersonalAiActionDto>(BASE, { method: "POST", body: JSON.stringify(body) }),
  );
}

export function usePatchPersonalAiAction() {
  return useInvalidatingMutation(({ id, patch }: { id: string; patch: Partial<PersonalAiActionInput> }) =>
    api<PersonalAiActionDto>(`${BASE}/${encodeURIComponent(id)}`, { method: "PATCH", body: JSON.stringify(patch) }),
  );
}

export function useDeletePersonalAiAction() {
  return useInvalidatingMutation((id: string) => api<void>(`${BASE}/${encodeURIComponent(id)}`, { method: "DELETE" }));
}

export function useReorderPersonalAiActions() {
  return useInvalidatingMutation((ids: string[]) =>
    api<{ actions: PersonalAiActionDto[] }>(`${BASE}/order`, { method: "PUT", body: JSON.stringify({ ids }) }).then(
      (body) => body.actions,
    ),
  );
}
