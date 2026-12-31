import type { ChatNoteFileDto } from "@knotebook/shared";
import { SECTION_ID_RE } from "../../extraction/read-text.js";

/** `from` and `to` in characters of the part; `end`: the text stops where the part does. `noText`: a page nothing was recognised on. */
export interface FilePartRead { id: string; from: number; to: number; end: boolean; noText: boolean }
/** One result about a file. `parts`: how many the file has. `cut`: the site has the text of only its beginning. */
export interface FileRead { parts: number; cut: boolean; read: FilePartRead[] }
/** What one answer read of a file, as part ids in ranges ("p1-5,p8"). `partly`: begun and not read to the end. */
export interface StoredFileRead { source: "upload" | "item"; id: string; noteId: string | null; parts: number; cut?: true; read: string; partly?: string; noText?: string }

interface PartStructured { id: string; text: string; notRecognized?: true }
export const filePartRead = (part: PartStructured, offset: number, truncated: boolean): FilePartRead => ({
  id: part.id, from: offset, to: offset + part.text.length, end: !truncated, noText: part.notRecognized === true,
});

/** "p3-6" as its first and last id's number; one id alone is a range of one. */
export function parseIdRange(range: string): { prefix: string; from: number; to: number } | null {
  const m = /^(p|s|sh|sec)([1-9]\d{0,5})(?:-\1?([1-9]\d{0,5}))?$/.exec(range);
  return m === null ? null : { prefix: m[1]!, from: Number(m[2]), to: Number(m[3] ?? m[2]) };
}

function idRanges(ids: Iterable<string>): string {
  const numbers = new Map<string, number[]>();
  for (const id of ids) {
    const m = SECTION_ID_RE.exec(id);
    if (m !== null) numbers.set(m[1]!, [...(numbers.get(m[1]!) ?? []), Number(m[2])]);
  }
  const out: string[] = [];
  for (const [prefix, all] of numbers) {
    all.sort((a, b) => a - b);
    for (let i = 0; i < all.length; i++) {
      const from = all[i]!;
      while (all[i + 1] === all[i]! + 1) i += 1;
      out.push(all[i] === from ? `${prefix}${from}` : `${prefix}${from}-${all[i]}`);
    }
  }
  return out.join(",");
}

function idsOf(ranges: unknown): string[] {
  if (typeof ranges !== "string") return [];
  return ranges.split(",").flatMap(range => {
    const r = parseIdRange(range);
    return r === null ? [] : Array.from({ length: Math.max(0, r.to - r.from + 1) }, (_, i) => `${r.prefix}${r.from + i}`);
  });
}

/** A part counts as read once its pages, in whatever order, cover it from its first character to its last. */
function isWhole(pages: readonly FilePartRead[]): boolean {
  let covered = 0;
  for (const p of [...pages].sort((a, b) => a.from - b.from)) {
    if (p.from > covered) return false;
    covered = Math.max(covered, p.to);
  }
  return pages.some(p => p.end && p.to === covered);
}

export function createFileReads() {
  const files = new Map<string, Pick<StoredFileRead, "source" | "id" | "noteId"> & { parts: number; cut: boolean; pages: Map<string, FilePartRead[]> }>();
  return {
    add(file: Pick<StoredFileRead, "source" | "id" | "noteId">, r: FileRead): void {
      let f = files.get(file.id);
      if (f === undefined) files.set(file.id, (f = { ...file, parts: 0, cut: false, pages: new Map() }));
      f.parts = r.parts;
      f.cut = r.cut;
      for (const p of r.read) {
        // An offset past the end gives an empty page that says nothing about the part.
        if (p.from > 0 && p.to === p.from) continue;
        f.pages.set(p.id, [...(f.pages.get(p.id) ?? []), p]);
      }
    },
    stored(): StoredFileRead[] {
      return [...files.values()].filter(f => f.pages.size > 0).map(({ pages, cut, ...file }) => {
        const all = [...pages];
        const empty = all.filter(([, ps]) => ps.some(p => p.noText));
        const whole = all.filter(([, ps]) => !ps.some(p => p.noText) && isWhole(ps));
        const partly = all.filter(([, ps]) => !ps.some(p => p.noText) && !isWhole(ps));
        const ranges = (entries: typeof all) => idRanges(entries.map(([id]) => id));
        return {
          ...file,
          ...(cut ? { cut: true as const } : {}),
          read: ranges(whole),
          ...(partly.length > 0 ? { partly: ranges(partly) } : {}),
          ...(empty.length > 0 ? { noText: ranges(empty) } : {}),
        };
      });
    },
  };
}

/** Of a stored value, which a later version may have written before a rollback. */
export function readableFileReads(files: unknown): StoredFileRead[] {
  if (!Array.isArray(files)) return [];
  return (files as StoredFileRead[]).filter(
    f => typeof f === "object" && f !== null && (f.source === "upload" || f.source === "item") && typeof f.id === "string" && (f.noteId === null || typeof f.noteId === "string") && Number.isInteger(f.parts) && f.parts > 0,
  );
}

const UNITS = { p: "page", s: "slide", sh: "sheet", sec: "section" } as const;

/**
 * All that `reads` of one file, oldest first, add up to; null when nothing is missing from it. A page begun in one answer and finished in another stays begun, so the count is never too high.
 * A read from when the file was split into another number of parts doesn't count: the same number may be another page.
 */
export function fileReadSum(reads: readonly StoredFileRead[]): Omit<ChatNoteFileDto, "fileName"> | null {
  const last = reads.at(-1);
  if (last === undefined) return null;
  const same = reads.filter(r => r.parts === last.parts);
  const read = new Set(same.flatMap(r => idsOf(r.read)));
  const noText = new Set(same.flatMap(r => idsOf(r.noText)).filter(id => !read.has(id)));
  const partly = new Set(same.flatMap(r => idsOf(r.partly)).filter(id => !read.has(id) && !noText.has(id)));
  const [first] = [...read, ...partly, ...noText];
  if (first === undefined || (read.size >= last.parts && last.cut !== true)) return null;
  return {
    unit: UNITS[SECTION_ID_RE.exec(first)![1] as keyof typeof UNITS],
    parts: last.parts,
    read: Math.min(read.size, last.parts),
    ...(partly.size > 0 ? { partly: partly.size } : {}),
    ...(noText.size > 0 ? { noText: noText.size } : {}),
    ...(last.cut === true ? { cut: true as const } : {}),
  };
}
