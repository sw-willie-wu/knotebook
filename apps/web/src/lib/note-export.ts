import type { ExportDocumentIr, ExporterFormat } from "@knotebook/shared";
import { ApiFail } from "@/api/client";

export type NoteExportFormat = "markdown" | "markdown-zip" | "html" | ExporterFormat;

/** Extracts the suggested download filename from a Content-Disposition header (RFC 5987 `filename*` preferred). */
export function parseContentDispositionFilename(header: string | null): string | null {
  if (!header) return null;
  const utf8Match = /filename\*\s*=\s*UTF-8''([^;\s]+)/i.exec(header);
  if (utf8Match?.[1]) {
    try {
      const decoded = decodeURIComponent(utf8Match[1]);
      if (decoded !== "") return decoded;
    } catch {
      // fall through to quoted filename
    }
  }
  const plainMatch = /filename\s*=\s*"([^"]+)"/i.exec(header) ?? /filename\s*=\s*([^;\s]+)/i.exec(header);
  if (plainMatch?.[1]) return plainMatch[1];
  return null;
}

function triggerBlobDownload(blob: Blob, filename: string): void {
  const url = URL.createObjectURL(blob);
  try {
    const a = document.createElement("a");
    a.href = url;
    a.download = filename;
    a.rel = "noopener";
    document.body.append(a);
    a.click();
    a.remove();
  } finally {
    // Defer revocation so browsers that read the object URL asynchronously on click don't fail.
    setTimeout(() => URL.revokeObjectURL(url), 1_000);
  }
}

async function throwResponseError(res: Response): Promise<never> {
  let code = "unknown";
  let message = `Request failed (${res.status})`;
  try {
    const body = (await res.json()) as { error?: { code?: string; message?: string } };
    if (body?.error?.code) code = body.error.code;
    if (body?.error?.message) message = body.error.message;
  } catch {
    // non-JSON error body
  }
  throw new ApiFail(res.status, code, message);
}

function sanitizeDownloadBase(title: string): string {
  const cleaned = (title || "Untitled").replace(/[<>:"/\\|?*\u0000-\u001f]+/g, " ").replace(/\s+/g, " ").trim();
  return cleaned || "Untitled";
}

function extensionForFormat(format: Exclude<NoteExportFormat, "html">): string {
  if (format === "markdown") return "md";
  if (format === "markdown-zip") return "zip";
  return format;
}

export async function downloadNoteExport(noteId: string, title: string, format: NoteExportFormat): Promise<void> {
  if (format === "html") {
    const res = await fetch(`/api/notes/${encodeURIComponent(noteId)}/export?format=ir`, {
      method: "GET",
      credentials: "same-origin",
    });
    if (!res.ok) await throwResponseError(res);
    const ir = (await res.json()) as ExportDocumentIr;
    const { inlineExportImages, renderExportIrToHtml } = await import("./note-export-html");
    const assetDataUris = await inlineExportImages(ir);
    const theme = document.documentElement.classList.contains("dark") ? "dark" : "light";
    const html = await renderExportIrToHtml(ir, { assetDataUris, theme });
    const filename = `${sanitizeDownloadBase(ir.title || title)}.html`;
    triggerBlobDownload(new Blob([html], { type: "text/html;charset=utf-8" }), filename);
    return;
  }

  const res = await fetch(`/api/notes/${encodeURIComponent(noteId)}/export?format=${encodeURIComponent(format)}`, {
    method: "GET",
    credentials: "same-origin",
  });
  if (!res.ok) await throwResponseError(res);
  const blob = await res.blob();
  const fallback = `${sanitizeDownloadBase(title)}.${extensionForFormat(format)}`;
  const filename = parseContentDispositionFilename(res.headers.get("content-disposition")) ?? fallback;
  triggerBlobDownload(blob, filename);
}
