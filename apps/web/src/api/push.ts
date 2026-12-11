import { useMutation, useQuery, useQueryClient, type UseMutationResult, type UseQueryResult } from "@tanstack/react-query";
import type { PushSettingsDto, PushSubscriptionInput, PushSubscriptionResultDto } from "@knotebook/shared";
import { api } from "./client";

/** The user id is in the key because logout doesn't clear the cache and another account must not see this one's settings. */
export const pushSettingsKey = (userId: string) => ["push", userId] as const;

export function fetchPushSettings(): Promise<PushSettingsDto> {
  return api<PushSettingsDto>("/api/push/settings");
}

export function putPushSubscription(body: PushSubscriptionInput): Promise<PushSubscriptionResultDto> {
  return api<PushSubscriptionResultDto>("/api/push/subscription", { method: "PUT", body: JSON.stringify(body) });
}

export function usePushSettings(userId: string | null, enabled = true): UseQueryResult<PushSettingsDto> {
  return useQuery({
    queryKey: pushSettingsKey(userId ?? ""),
    queryFn: fetchPushSettings,
    enabled: userId !== null && enabled,
  });
}

export function useUpdatePushSettings(userId: string): UseMutationResult<PushSettingsDto, Error, { agentNotifications: boolean }> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: { agentNotifications: boolean }) =>
      api<PushSettingsDto>("/api/push/settings", { method: "PATCH", body: JSON.stringify(body) }),
    onSuccess: (settings) => queryClient.setQueryData(pushSettingsKey(userId), settings),
  });
}
