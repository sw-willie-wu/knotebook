import type { ExtractionStatusDto } from "@knotebook/shared";

type Sidecar = NonNullable<ExtractionStatusDto["sidecar"]>;

export function extractionSidecar(o: Partial<Sidecar> = {}): Sidecar {
  return {
    release: "1.2.0",
    extractorVersion: 1,
    flavor: "ocr",
    ocr: true,
    render: true,
    formats: ["application/pdf", "text/plain"],
    maxBodyBytes: 4 * 1024 ** 3,
    ...o,
  };
}

export function extractionStatusDto(o: Partial<ExtractionStatusDto> = {}): ExtractionStatusDto {
  return {
    status: "connected",
    checkedAt: "2026-01-01T00:00:00.000Z",
    sidecar: extractionSidecar(),
    ocrMode: "sidecar",
    effectiveOcr: "sidecar",
    counts: { pending: 3, done: 10, partial: 2, failed: 1, unsupported: 4 },
    rerecognize: { eligible: 2, queued: 0 },
    ...o,
  };
}

export const EXTRACTION_NOT_CONFIGURED: ExtractionStatusDto = extractionStatusDto({
  status: "not_configured",
  checkedAt: null,
  sidecar: null,
  effectiveOcr: "off",
  counts: { pending: 0, done: 0, partial: 0, failed: 0, unsupported: 0 },
  rerecognize: { eligible: 0, queued: 0 },
});
