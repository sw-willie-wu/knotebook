import type { ReferenceCopyPreviewDto } from "@knotebook/shared";

export const PREVIEW_URL = "/api/notes/reference-copy-preview";

export function copyPreview(over: Partial<ReferenceCopyPreviewDto> = {}): ReferenceCopyPreviewDto {
  return { files: 0, fileBytes: 0, links: 0, unreadable: 0, notes: 0, blocked: null, ...over };
}
