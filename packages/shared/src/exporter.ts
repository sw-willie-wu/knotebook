export const EXPORTER_FORMATS = ["pdf", "docx", "pptx"] as const;
export type ExporterFormat = (typeof EXPORTER_FORMATS)[number];

export type ExporterConnection = "not_configured" | "connected" | "unreachable" | "unauthorized" | "incompatible";

export interface ExporterSidecarMeta {
  name: string;
  release: string;
  exporterVersion: string;
  flavor: string;
  engines: Record<string, string>;
  formats: ExporterFormat[];
  maxConcurrency: number;
  maxBodyBytes: number;
  maxAssets: number;
  timeoutSec: number;
}

export interface ExporterStatusDto {
  status: ExporterConnection;
  /** null before the first health check: show "not checked yet", not "unreachable". */
  checkedAt: string | null;
  /** From the last successful health check, kept while the exporter is unreachable. */
  sidecar: ExporterSidecarMeta | null;
}

export interface ExportCapabilitiesDto {
  formats: ExporterFormat[];
}
