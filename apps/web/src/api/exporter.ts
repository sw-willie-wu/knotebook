import { useMutation, useQuery, useQueryClient, type UseMutationResult, type UseQueryResult } from "@tanstack/react-query";
import type { ExportCapabilitiesDto, ExporterStatusDto } from "@knotebook/shared";
import { api } from "./client";

export const EXPORTER_STATUS_QUERY_KEY = ["admin", "exporter"] as const;
export const EXPORT_CAPABILITIES_QUERY_KEY = ["notes", "export-capabilities"] as const;

export function useExporterStatus(): UseQueryResult<ExporterStatusDto> {
  return useQuery({
    queryKey: EXPORTER_STATUS_QUERY_KEY,
    queryFn: () => api<ExporterStatusDto>("/api/admin/exporter"),
  });
}

export function useRecheckExporter(): UseMutationResult<ExporterStatusDto, unknown, void> {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: () => api<ExporterStatusDto>("/api/admin/exporter/check", { method: "POST" }),
    onSuccess: (updated) => {
      queryClient.setQueryData(EXPORTER_STATUS_QUERY_KEY, updated);
      void queryClient.invalidateQueries({ queryKey: EXPORT_CAPABILITIES_QUERY_KEY });
    },
  });
}

export function useExportCapabilities(): UseQueryResult<ExportCapabilitiesDto> {
  return useQuery({
    queryKey: EXPORT_CAPABILITIES_QUERY_KEY,
    queryFn: () => api<ExportCapabilitiesDto>("/api/notes/export-capabilities"),
    staleTime: 60_000,
    retry: false,
  });
}
