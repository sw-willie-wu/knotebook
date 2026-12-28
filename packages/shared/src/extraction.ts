export type ExtractorConnection = "not_configured" | "connected" | "unreachable" | "unauthorized" | "incompatible";

export type AttachmentOcrModeDto = "off" | "sidecar" | "model";

export interface ExtractionStatusDto {
  status: ExtractorConnection;
  /** null before the first health check: show "not checked yet", not "unreachable". */
  checkedAt: string | null;
  /** From the last successful health check, kept while the extractor is unreachable. */
  sidecar: { release: string; extractorVersion: number; flavor: "standard" | "ocr"; ocr: boolean; render: boolean; formats: string[]; maxBodyBytes: number } | null;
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

/** No state means there is nothing to say about the file: no extractor, a type it doesn't read, or a file never read while the extractor hasn't connected since the server started. */
export type FileTextStateDto =
  | { state: "pending" }
  | { state: "done" }
  | { state: "failed"; reason: "too_large"; limitBytes: number }
  | { state: "failed"; reason: "too_large_before" | "encrypted" | "timeout" | "too_complex" | "unreadable" | "no_text" | "other" }
  | { state: "partial"; reason: "pages" | "length" | "time" | "stopped" | "unrecognized"; readPages: number; pageCount: number | null; unrecognizedPages: number };

export interface TextRetryResponseDto {
  textState: Extract<FileTextStateDto, { state: "pending" }>;
}

export interface NoteFileTextStatesDto {
  files: Array<{ uploadId: string; textState: FileTextStateDto }>;
}
