import type { ExtractionRowStatus } from "../db/schema.js";

export interface ResumePoint {
  fromPage: number;
  /** UTF-16 code units of the stored pages before `fromPage`. */
  charsBefore: number;
}

export interface CutRow { status: ExtractionRowStatus; extractorVersion: number | null; truncatedReason: string | null; pageCount: number | null }

const essenceOf = (mime: string) => mime.split(";")[0]!.trim().toLowerCase();

export function mayResume(row: CutRow, mime: string, extractorVersion: number): boolean {
  return row.status === "partial" && row.pageCount !== null && row.extractorVersion === extractorVersion && essenceOf(mime) === "application/pdf"
    && row.truncatedReason !== "max_segments";
}

/** The first page to read again of a scan that was cut short, or null when it has to be read from its first page. `segments` are all the stored ones. */
export function resumePageOf(
  row: Pick<CutRow, "truncatedReason" | "pageCount">,
  segments: ReadonlyArray<{ kind: string; number: number; source: string }>,
): number | null {
  if (segments.some(s => s.kind !== "page")) return null;
  let lastRecognised = 0;
  let lastStored = 0;
  for (const s of segments) {
    lastStored = Math.max(lastStored, s.number);
    if (s.source === "ocr") lastRecognised = Math.max(lastRecognised, s.number);
  }
  if (lastRecognised === 0) return null;
  // Text recognition takes the pages in order, but only after the text layers of all pages: pages without text after the last recognised one are still to
  // be read, those before it are pages it failed on. A blank page it has read is `ocr` too. A stopped worker gives no reason, so there this is the only sign
  // of where it was.
  let next = lastStored + 1;
  for (const s of segments) if (s.source === "none" && s.number > lastRecognised) next = Math.min(next, s.number);
  // The text limit may have cut the last recognised page itself.
  if (row.truncatedReason === "max_chars") next = lastRecognised;
  return next > 1 && row.pageCount !== null && next <= row.pageCount ? next : null;
}
