import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import type { ContentSettingsDto } from "@knotebook/shared";
import { api } from "./client";
import { AUTH_CONFIG_QUERY_KEY } from "./authConfig";

export const CONTENT_SETTINGS_QUERY_KEY = ["admin", "content-settings"] as const;

export function useContentSettings() {
  return useQuery({ queryKey: CONTENT_SETTINGS_QUERY_KEY, queryFn: () => api<ContentSettingsDto>("/api/admin/content-settings") });
}

/** Invalidates the public `['auth-config']`: open note pages read the policy from it. */
export function useUpdateContentSettings() {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (frameScripts: ContentSettingsDto["frameScripts"]) =>
      api<ContentSettingsDto>("/api/admin/content-settings", { method: "PATCH", body: JSON.stringify({ frameScripts }) }),
    onSuccess: (updated) => {
      queryClient.setQueryData(CONTENT_SETTINGS_QUERY_KEY, updated);
      void queryClient.invalidateQueries({ queryKey: AUTH_CONFIG_QUERY_KEY });
    },
  });
}
