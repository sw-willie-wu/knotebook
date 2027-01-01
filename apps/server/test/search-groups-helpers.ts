import { eq, sql } from "drizzle-orm";
import { parseSearchQuery, type SearchGroupDto, type SearchGroupKind, type SearchQuery } from "@knotebook/shared";
import type { Db } from "../src/db/index.js";
import { noteSearchSections, noteSearchState, spaceItems, uploads } from "../src/db/schema.js";
import { SearchGate } from "../src/notes/search-gate.js";
import { decodeGroupCursor, failedGroupDto, searchGroups, toSearchGroupDto } from "../src/notes/search-groups.js";
import { SEARCH_GROUPS_TUNING, type SearchGroupsTuning } from "../src/notes/search-groups-tuning.js";
import type { NotesWithin } from "../src/notes/search-groups-sql.js";
import { ATTACHMENT_SOURCE } from "../src/notes/search-source.js";
import type { SearchGroupsHooks } from "../src/notes/tx/search-groups.js";
import { insertUpload, seedExtraction } from "./extraction-helpers.js";
import { seedLibraryFileWithText } from "./reference-text-helpers.js";
import { seedIndexedNote } from "./search-helpers.js";

type Space = { ownerId: string } | { groupId: string };

export function queryOf(q: string): SearchQuery {
  const r = parseSearchQuery(q);
  if (!r.ok) throw new Error(`${q}: ${r.reason}`);
  return r.query;
}

export interface GroupsOpts {
  kinds?: SearchGroupKind[];
  limit?: number;
  fileText?: boolean;
  tagIds?: string[];
  within?: NotesWithin;
  cursor?: string;
  tuning?: Partial<SearchGroupsTuning>;
  hooks?: SearchGroupsHooks;
  signal?: AbortSignal;
  /** Called as each kind arrives. */
  onKind?: (kind: SearchGroupKind) => void;
  /** How many kinds may be searched at once. */
  places?: number;
}

/** The groups in the order they arrived, as the API gives them. */
export async function groupsOf(db: Db, userId: string, q: string, o: GroupsOpts = {}): Promise<SearchGroupDto[]> {
  const key = { query: queryOf(q), tagIds: o.tagIds ?? [], fileText: o.fileText ?? true };
  const kinds = o.kinds ?? ["note", "attachment", "library"];
  const cursor = o.cursor === undefined ? null : decodeGroupCursor(o.cursor, key, kinds[0]!);
  if (o.cursor !== undefined && cursor === null) throw new Error("the cursor doesn't belong to this search");
  const out: SearchGroupDto[] = [];
  await searchGroups(db, {
    scope: { userId, tagIds: key.tagIds, within: o.within }, query: key.query, kinds, limit: o.limit ?? 20, fileText: key.fileText, cursor,
    tuning: { ...SEARCH_GROUPS_TUNING, ...o.tuning }, hooks: o.hooks, signal: o.signal,
    gate: new SearchGate({ concurrency: o.places ?? 3, perUser: 3, waitMs: 15_000 }),
    onGroup: (kind, g) => {
      o.onKind?.(kind);
      out.push(g === null ? failedGroupDto(kind, o.cursor ?? null) : toSearchGroupDto(key, g, o.cursor ?? null));
    },
    onError: () => {},
  });
  return out;
}

export async function groupOf(db: Db, userId: string, q: string, kind: SearchGroupKind, o: Omit<GroupsOpts, "kinds"> = {}): Promise<SearchGroupDto> {
  return (await groupsOf(db, userId, q, { ...o, kinds: [kind] }))[0]!;
}

/** What a kind found, as ids in order, after checking that the total agrees with the list. */
export async function idsOf(db: Db, userId: string, q: string, kind: SearchGroupKind, o: Omit<GroupsOpts, "kinds" | "limit"> = {}): Promise<string[]> {
  const g = await groupOf(db, userId, q, kind, { ...o, limit: 50 });
  if (g.total !== g.results.length) throw new Error(`total ${g.total}, listed ${g.results.length}`);
  return g.results.map(r => r.id);
}

export const note = async (db: Db, space: Space, title: string, ...paragraphs: string[]): Promise<string> =>
  (await seedIndexedNote(db, space, title, paragraphs.flatMap((text, i) => [{ id: `h${i}`, type: "heading", text: `part ${i}` }, { id: `p${i}`, text }]))).id;

export interface FileOpts {
  name?: string | null;
  mime?: string;
  pages?: string[];
  at?: Date;
  source?: "text_layer" | "ocr";
}

/** `shown: false` leaves the attachment out of the note's text, as after its block was deleted. */
export async function attachment(db: Db, noteId: string, uploaderId: string, o: FileOpts & { shown?: boolean } = {}): Promise<string> {
  const id = await insertUpload(db, noteId, uploaderId, { mime: o.mime });
  await db.update(uploads).set({ fileName: o.name === undefined ? "report.pdf" : o.name, ...(o.at ? { createdAt: o.at } : {}) }).where(eq(uploads.id, id));
  const pages = o.pages ?? [];
  if (pages.length > 0) {
    await seedExtraction(db, id, { status: "done", segments: pages.map((text, i) => ({ number: i + 1, source: o.source ?? "text_layer", text })) });
    await db.insert(noteSearchSections).values(pages.map((body, i) => ({ noteId, sourceKind: ATTACHMENT_SOURCE, sourceId: id, sectionId: `p${i + 1}`, ord: i, heading: "", body })));
  }
  if (o.shown !== false) {
    await db
      .insert(noteSearchState)
      .values({ noteId, extractorVersion: 1, sourceVersion: 1, contentHash: "x", indexedUnits: 0, capped: false, uploadIds: [id] })
      .onConflictDoUpdate({ target: noteSearchState.noteId, set: { uploadIds: sql`${noteSearchState.uploadIds} || ${id}::uuid` } });
  }
  return id;
}

export async function libraryFile(db: Db, space: Space, o: FileOpts = {}): Promise<string> {
  const id = await seedLibraryFileWithText(db, space, (o.pages ?? []).map((text, i) => ({ number: i + 1, text, source: o.source })), { fileName: o.name, mime: o.mime });
  if (o.at) await db.update(spaceItems).set({ createdAt: o.at }).where(eq(spaceItems.id, id));
  return id;
}
