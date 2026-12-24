import { useMutation, useQuery, useQueryClient, type UseMutationResult, type UseQueryResult } from "@tanstack/react-query";
import type { ExtractionSettingsPatchBody, ExtractionStatusDto, RerecognizeResponseDto } from "@knotebook/shared";
import { api } from "./client";

export const EXTRACTION_QUERY_KEY = ["admin", "extraction"] as const;

/** Not polled: counting can take seconds on a large site. */
export function useExtractionStatus(): UseQueryResult<ExtractionStatusDto> {
  return useQuery({ queryKey: EXTRACTION_QUERY_KEY, queryFn: () => api<ExtractionStatusDto>("/api/admin/extraction") });
}

/**
 * The response is the whole status, so it replaces the cache without another request. A status fetch still running
 * may have read the old mode, so it is cancelled before the request and again before the cache is written.
 */
export function useUpdateExtractionSettings(): UseMutationResult<ExtractionStatusDto, unknown, ExtractionSettingsPatchBody> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (body: ExtractionSettingsPatchBody) => api<ExtractionStatusDto>("/api/admin/extraction", { method: "PATCH", body: JSON.stringify(body) }),
    onMutate: () => queryClient.cancelQueries({ queryKey: EXTRACTION_QUERY_KEY }),
    onSuccess: async (updated) => {
      await queryClient.cancelQueries({ queryKey: EXTRACTION_QUERY_KEY });
      queryClient.setQueryData(EXTRACTION_QUERY_KEY, updated);
    },
  });
}

/** Refetches on failure too: a 409 means OCR became unavailable, which the page should show. */
export function useRerecognize(): UseMutationResult<RerecognizeResponseDto, unknown, void> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api<RerecognizeResponseDto>("/api/admin/extraction/rerecognize", { method: "POST" }),
    onSettled: () => {
      void queryClient.invalidateQueries({ queryKey: EXTRACTION_QUERY_KEY });
    },
  });
}
