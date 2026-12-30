import type { NoteDto, SearchGroupDto, SearchGroupKind, SearchGroupsDto, SearchPlaceDto, SearchResultDto } from "@knotebook/shared";
import { OWNER_PERMS } from "./fixtures";

export const jsonResponse = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

export function searchNote(id: string, title = `Note ${id}`, over: Partial<NoteDto> = {}): NoteDto {
  return {
    id, title, ownerId: "u1", role: "owner", createdAt: "2026-01-01T00:00:00.000Z", updatedAt: "2026-01-01T00:00:00.000Z",
    slug: `slug-${id}`, slugIsCustom: false, prevSlug: null, ownerHandle: "alice", lastEdited: null, group: null, groupId: null, folderId: null,
    permissions: OWNER_PERMS, ...over,
  };
}

export const place = (snippet: string, over: Partial<SearchPlaceDto> = {}): SearchPlaceDto => ({ sectionId: "_top", heading: "", snippet, ...over });

type FoundOver = { placeCount?: number; nextPlaces?: string | null };
const found = (id: string, places: SearchPlaceDto[], over: FoundOver) => ({ id, nameMatched: places.length === 0, words: [], places, placeCount: over.placeCount ?? places.length, nextPlaces: over.nextPlaces ?? null });

export const foundNote = (note: NoteDto, places: SearchPlaceDto[] = [], over: FoundOver = {}): SearchResultDto => ({ kind: "note", ...found(note.id, places, over), note });

export function foundAttachment(id: string, name: string, places: SearchPlaceDto[] = [], over: FoundOver & { mime?: string; noteId?: string; noteTitle?: string; notePath?: string } = {}): SearchResultDto {
  return { kind: "attachment", ...found(id, places, over), name, mime: over.mime ?? "application/pdf", noteId: over.noteId ?? "n1", noteTitle: over.noteTitle ?? "Note n1", notePath: over.notePath ?? "/@alice/slug-n1" };
}

type LibraryResult = Extract<SearchResultDto, { kind: "library" }>;
export function foundLibrary(id: string, name: string, places: SearchPlaceDto[] = [], over: FoundOver & Partial<Pick<LibraryResult, "mime" | "space" | "viaNote">> = {}): SearchResultDto {
  return { kind: "library", ...found(id, places, over), name, mime: over.mime ?? "application/pdf", space: over.space === undefined ? { kind: "personal" } : over.space, viaNote: over.viaNote ?? null };
}

export const group = (kind: SearchGroupKind, results: SearchResultDto[] = [], over: Partial<SearchGroupDto> = {}): SearchGroupDto => ({ kind, total: results.length, results, nextCursor: null, ...over });

/** The kinds not given found nothing. */
export function groupsBody(groups: SearchGroupDto[] = [], fileText = true): SearchGroupsDto {
  const kinds: SearchGroupKind[] = ["note", "attachment", "library"];
  return { groups: kinds.map((k) => groups.find((g) => g.kind === k) ?? group(k)), fileText };
}

/** A reply sent a line at a time. */
export function lineReply(signal?: AbortSignal | null) {
  let controller!: ReadableStreamDefaultController<Uint8Array>;
  const encoder = new TextEncoder();
  const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
  signal?.addEventListener("abort", () => controller.error(new DOMException("Aborted", "AbortError")));
  return {
    response: new Response(body, { status: 200, headers: { "Content-Type": "application/x-ndjson; charset=utf-8" } }),
    raw: (part: string | Uint8Array) => controller.enqueue(typeof part === "string" ? encoder.encode(part) : part),
    group: (g: SearchGroupDto) => controller.enqueue(encoder.encode(`${JSON.stringify({ group: g })}\n`)),
    /** The last line and the end of the reply. */
    done: (fileText = true) => {
      controller.enqueue(encoder.encode(`${JSON.stringify({ done: true, fileText })}\n`));
      controller.close();
    },
    /** The connection goes before the last line. */
    cut: () => controller.error(new TypeError("network error")),
  };
}

/** What the search answers when only titles match. */
export function titleSearch(notes: readonly NoteDto[], url: string): Response {
  const q = (new URL(url, "http://x").searchParams.get("q") ?? "").toLowerCase();
  return jsonResponse(groupsBody([group("note", notes.filter((n) => n.title.toLowerCase().includes(q)).map((n) => foundNote(n)))]));
}
