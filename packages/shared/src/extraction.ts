export type ExtractorConnection = "not_configured" | "connected" | "unreachable" | "unauthorized" | "incompatible";

export type AttachmentOcrModeDto = "off" | "sidecar" | "model";

export interface ExtractionStatusDto {
  status: ExtractorConnection;
  /** null before the first health check: show "not checked yet", not "unreachable". */
  checkedAt: string | null;
  /** From the last successful health check, kept while the extractor is unreachable. */
  sidecar: { release: string; extractorVersion: number; flavor: "standard" | "ocr"; ocr: boolean; render: boolean; formats: string[] } | null;
  ocrMode: AttachmentOcrModeDto;
  effectiveOcr: "off" | "sidecar";
  /** Attachments and library files together; attachments of notes in the trash are left out; `pending` also counts files in scope that have no row yet. */
  counts: { pending: number; done: number; partial: number; failed: number; unsupported: number };
  rerecognize: { eligible: number; queued: number };
}

export interface ExtractionSettingsPatchBody {
  ocrMode: "off" | "sidecar";
}

export interface RerecognizeResponseDto {
  queued: number;
}
