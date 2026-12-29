import { ApiFail } from "@/api/client";

export type NoteExportFormat = "markdown" | "markdown-zip";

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

export async function downloadNoteExport(noteId: string, title: string, format: NoteExportFormat): Promise<void> {
  const res = await fetch(`/api/notes/${encodeURIComponent(noteId)}/export?format=${encodeURIComponent(format)}`, {
    method: "GET",
    credentials: "same-origin",
  });
  if (!res.ok) {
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
  const blob = await res.blob();
  const ext = format === "markdown" ? "md" : "zip";
  const fallback = `${(title || "Untitled").trim() || "Untitled"}.${ext}`;
  const filename = parseContentDispositionFilename(res.headers.get("content-disposition")) ?? fallback;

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
