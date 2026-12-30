import { UPLOAD_TEXT_KEEP_EXTENSIONS, UUID_RE } from "@knotebook/shared";

export type FilePreviewKind = "text" | "pdf";

export interface FilePreviewRequest {
  kind: FilePreviewKind;
  url: string;
  name: string;
  origin: HTMLAnchorElement;
}

/** The name link `collab/upload-block-status.ts` puts on file blocks; its text is the block's name. */
export const FILE_NAME_LINK = '.bn-block-content[data-content-type="file"] .bn-file-name a[href]';

export const PREVIEW_LINK_ATTR = "data-file-preview";
export const PREVIEW_NAME_ATTR = "data-file-preview-name";

export const FILE_PREVIEW_LINK = `${FILE_NAME_LINK}, a[href][${PREVIEW_LINK_ATTR}]`;

/** The name attribute exists because a link's text can carry more than the name (a size line). */
export function previewNameOf(link: HTMLAnchorElement): string {
  return link.getAttribute(PREVIEW_NAME_ATTR) ?? link.textContent ?? "";
}

// Same shapes as the member, public and trash-preview upload routes and the space-item file route; one segment per path part, so nothing else under /api/ matches.
const UPLOAD_PATH = /^\/api\/(?:uploads|public\/notes\/[^/]+(?:\/[^/]+)?\/uploads|trash\/[^/]+\/uploads)\/[^/]+$|^\/api\/space-items\/[^/]+\/file$/;

export function isSiteUploadUrl(href: string, base: string = window.location.href): boolean {
  if (href === "") return false;
  let url: URL;
  try {
    url = new URL(href, base);
  } catch {
    return false;
  }
  return url.origin === new URL(base).origin && UPLOAD_PATH.test(url.pathname);
}

export function isUploadLinkFor(href: string, uploadId: string, base: string = window.location.href): boolean {
  if (href === "") return false;
  let url: URL;
  try {
    url = new URL(href, base);
  } catch {
    return false;
  }
  return url.origin === new URL(base).origin && url.pathname.toLowerCase() === `/api/uploads/${uploadId}`.toLowerCase();
}

export function isSpaceItemLinkFor(href: string, itemId: string, base: string = window.location.href): boolean {
  if (href === "") return false;
  let url: URL;
  try {
    url = new URL(href, base);
  } catch {
    return false;
  }
  return url.origin === new URL(base).origin && url.pathname.toLowerCase() === `/api/space-items/${itemId}/file`.toLowerCase();
}

const UPLOADED_FILE_PATH = /^\/api\/(?:uploads\/([^/]+)|space-items\/([^/]+)\/file)$/i;

/** The lower-cased id of an upload or a library file; both are random UUIDs, so one map can hold either. */
export function uploadedFileId(href: string, base: string = window.location.href): string | null {
  if (href === "") return null;
  let url: URL;
  try {
    url = new URL(href, base);
  } catch {
    return null;
  }
  if (url.origin !== new URL(base).origin) return null;
  const match = UPLOADED_FILE_PATH.exec(url.pathname);
  const id = match?.[1] ?? match?.[2] ?? "";
  // One malformed id would have the server refuse a whole request for states.
  return UUID_RE.test(id) ? id.toLowerCase() : null;
}

export function withPdfPage(url: string, page: number): string {
  const hash = url.indexOf("#");
  return `${hash === -1 ? url : url.slice(0, hash)}#page=${page}`;
}

export function filePreviewKind(name: string): FilePreviewKind | null {
  const trimmed = name.trim();
  const dot = trimmed.lastIndexOf(".");
  if (dot <= 0) return null;
  const ext = trimmed.slice(dot + 1).toLowerCase();
  if (ext === "pdf") return "pdf";
  return UPLOAD_TEXT_KEEP_EXTENSIONS.includes(ext) ? "text" : null;
}

/** Ctrl/Cmd/Shift/Alt and non-primary clicks keep the browser's own handling (new tab, new window, download). */
export function isPlainClick(event: MouseEvent): boolean {
  return event.button === 0 && !event.ctrlKey && !event.metaKey && !event.shiftKey && !event.altKey;
}
