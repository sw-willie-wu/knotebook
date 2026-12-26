import { CancelledError, useQuery, type QueryClient, type UseQueryResult } from "@tanstack/react-query";
import type { AuthConfigDto } from "@knotebook/shared";
import { api } from "./client";

export const AUTH_CONFIG_QUERY_KEY = ["auth-config"] as const;

const fetchConfig = () => api<AuthConfigDto>("/api/auth/config");

export function useAuthConfig({ enabled = true }: { enabled?: boolean } = {}): UseQueryResult<AuthConfigDto> {
  return useQuery({ queryKey: AUTH_CONFIG_QUERY_KEY, queryFn: fetchConfig, enabled });
}

/** Sends a request of its own even when the cache is fresh, and stores the answer for every `useAuthConfig` reader. */
export async function fetchAuthConfig(queryClient: QueryClient): Promise<AuthConfigDto> {
  // fetchQuery would otherwise hand back a request that left before the caller asked.
  await queryClient.cancelQueries({ queryKey: AUTH_CONFIG_QUERY_KEY });
  let answer: AuthConfigDto | undefined;
  const result = await queryClient.fetchQuery({ queryKey: AUTH_CONFIG_QUERY_KEY, queryFn: async () => (answer = await fetchConfig()), staleTime: 0 });
  // A later cancel (another press, an invalidation) resolves fetchQuery with the data cached before this call.
  if (result !== answer) throw new CancelledError();
  return result;
}
