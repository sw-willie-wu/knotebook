import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import {
  canonicalNotePath, SEARCH_FILE_TYPES_MAX, SEARCH_TERMS_MAX, searchQueryKey, uploadServedName,
  type SearchFound, type SearchGroupDto, type SearchGroupKind, type SearchPlaceDto, type SearchPlacesDto, type SearchQuery, type SearchResultDto, type SearchSyntaxProblem,
} from "@knotebook/shared";
import type { Db } from "../db/index.js";
import { partId, partOfId, type PartKind } from "../extraction/read-text.js";
import { decodeKeysetCursor, encodeKeysetCursor, parseCursorTimestamp } from "../mcp/keyset-cursor.js";
import { truncateCodeUnits } from "../mcp/limits.js";
import { accessFromListRow } from "./list-query.js";
import { toNoteDto } from "./note-dto.js";
import { SearchGateError, type SearchGate } from "./search-gate.js";
import { placeWordsOf, wantedWordsOf, type FoundFileRow, type FoundNoteRow, type PlaceRow } from "./search-groups-sql.js";
import { buildSnippet } from "./search-snippet.js";
import { UUID_RE } from "./service.js";
import {
  cancelStatementInTx, runSearchGroupInTx, runSearchPlacesInTx, SearchAbandonedError, unfinishedGroup,
  type FoundGroup, type FoundPlaces, type GroupCursor, type RunningStatement, type SearchGroupInput, type SearchPlacesInput,
} from "./tx/search-groups.js";

async function cancellable<T>(db: Db, signal: AbortSignal | undefined, body: (statement: RunningStatement) => Promise<T>): Promise<T> {
  const statement: RunningStatement = { pid: null, running: false, cancelling: null };
  const onGone = () => {
    // Failing to cancel only means waiting for the statement's own time limit.
    db.transaction(tx => cancelStatementInTx(tx, statement)).catch(() => {});
  };
  signal?.addEventListener("abort", onGone, { once: true });
  try {
    return await body(statement);
  } finally {
    signal?.removeEventListener("abort", onGone);
  }
}

/** Places go to waiting kinds in this order: notes are quickest, and attachments have the most text. */
const START_ORDER = ["note", "library", "attachment"] as const satisfies readonly SearchGroupKind[];

export interface SearchGroupsInput extends Omit<SearchGroupInput, "kind" | "requestEnd" | "reservedMs" | "statement"> {
  kinds: readonly SearchGroupKind[];
  gate: SearchGate;
  /** Typed into the search box: takes the place of this person's earlier ones that still wait. */
  typed?: boolean;
  /** Called once for each kind as soon as it is done, in any order. `null`: that kind failed. */
  onGroup: (kind: SearchGroupKind, group: FoundGroup | null) => void;
  onError: (kind: SearchGroupKind, err: unknown) => void;
}

/**
 * Searches each kind on a connection of its own, so that a slow one holds up no other; with few places at the gate they
 * run one after another. Each sees the database as it was when it started. Rejects only when no kind could be searched.
 */
export async function searchGroups(db: Db, input: SearchGroupsInput): Promise<void> {
  const { kinds, gate, typed = false, onGroup, onError, ...shared } = input;
  const { tuning, signal, scope } = shared;
  if (typed) gate.dropReplaceable(scope.userId);
  let requestEnd: number | null = null;
  let filesLeft = kinds.filter(k => k !== "note").length;
  const timeUp = new AbortController();
  let timer: NodeJS.Timeout | undefined;
  let anySent = false;
  // Until one kind is done there is still the chance to answer with an ordinary error.
  const held: Array<() => void> = [];
  const errors: unknown[] = [];
  const send = (kind: SearchGroupKind, group: FoundGroup | null) => {
    onGroup(kind, group);
    anySent = true;
    for (const f of held.splice(0)) f();
  };
  const giveUp = (kind: SearchGroupKind, group: FoundGroup | null, err: unknown) => {
    errors.push(err);
    if (anySent) onGroup(kind, group);
    else held.push(() => onGroup(kind, group));
  };

  const searchKind = async (kind: SearchGroupKind): Promise<void> => {
    let release: () => void;
    try {
      release = await gate.acquire(scope.userId, { signal: signal === undefined ? timeUp.signal : AbortSignal.any([signal, timeUp.signal]), replaceable: typed });
    } catch (err) {
      if (signal?.aborted !== true) giveUp(kind, unfinishedGroup(kind), err);
      return;
    }
    try {
      if (requestEnd === null) {
        requestEnd = performance.now() + tuning.requestMs;
        timer = setTimeout(() => timeUp.abort(), tuning.requestMs);
      }
      const end = requestEnd;
      const reservedMs = filesLeft * tuning.fileNamesMs;
      const group = await cancellable(db, signal, statement => {
        const one = { ...shared, kind, requestEnd: end, reservedMs, statement };
        return db.transaction(tx => runSearchGroupInTx(tx, one));
      });
      if (signal?.aborted !== true) send(kind, group);
    } catch (err) {
      if (signal?.aborted === true) return;
      onError(kind, err);
      giveUp(kind, null, err);
    } finally {
      if (kind !== "note") filesLeft -= 1;
      release();
    }
  };

  try {
    await Promise.all(START_ORDER.filter(k => kinds.includes(k)).map(searchKind));
  } finally {
    clearTimeout(timer);
  }
  if (signal?.aborted) throw new SearchAbandonedError();
  if (!anySent && errors.length > 0) throw errors.find(e => !(e instanceof SearchGateError)) ?? errors[0];
}

/** Rejects with `SearchGateError` when it isn't its turn in time. */
export async function searchPlaces(db: Db, gate: SearchGate, input: Omit<SearchPlacesInput, "statement">): Promise<FoundPlaces> {
  const release = await gate.acquire(input.scope.userId, { signal: input.signal });
  try {
    return await cancellable(db, input.signal, statement => {
      const withStatement = { ...input, statement };
      return db.transaction(tx => runSearchPlacesInTx(tx, withStatement));
    });
  } finally {
    release();
  }
}

export const SEARCH_PROBLEMS: Record<SearchSyntaxProblem, string> = {
  empty: "There is nothing to search for.",
  too_many: `The search text can have up to ${SEARCH_TERMS_MAX} words or phrases and ${SEARCH_FILE_TYPES_MAX} file types, the excluded ones included.`,
  only_excluded: "The search text only says what to leave out. Add a word to look for.",
};

const SNIPPET_MAX = 160;
const LABEL_MAX = 200;

/** How the texts of a place are measured and cut. */
export interface PlaceCut {
  /** What a character counts for of the snippet's 160. */
  cost(cp: string): number;
  label(text: string): string;
}
const PLAIN_CUT: PlaceCut = { cost: cp => cp.length, label: text => truncateCodeUnits(text, LABEL_MAX).text };

export interface SearchKeyParts {
  query: SearchQuery;
  tagIds: readonly string[];
  fileText: boolean;
}

const digest = (parts: unknown): string => createHash("sha256").update(JSON.stringify(parts), "utf8").digest("hex").slice(0, 16);
// Of one kind, not of the request's kinds: the next page is asked for with one kind, whatever the first came with.
const groupPrint = (k: SearchKeyParts, kind: SearchGroupKind): string => digest(["group", kind, searchQueryKey(k.query), [...k.tagIds].sort(), k.fileText]);
const placesPrint = (k: Pick<SearchKeyParts, "query" | "fileText">, kind: SearchGroupKind, id: string): string => digest(["places", kind, id, searchQueryKey(k.query), k.fileText]);

const COUNT_RE = /^(0|[1-9][0-9]{0,8})$/;
const AT_RE = /^(\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3})\d{3}Z$/;

export function encodeGroupCursor(k: SearchKeyParts, kind: SearchGroupKind, c: GroupCursor): string {
  const { words, nameMatched, places, at, id } = c.key;
  return encodeKeysetCursor("g", [groupPrint(k, kind), c.namesOnly ? "n" : "t", String(words), nameMatched ? "1" : "0", String(places), at, id]);
}

export function decodeGroupCursor(raw: string, k: SearchKeyParts, kind: SearchGroupKind): GroupCursor | null {
  const parts = decodeKeysetCursor(raw, "g", 7);
  if (parts === null) return null;
  const [print, mode, words, name, places, at, id] = parts as [string, string, string, string, string, string, string];
  if (print !== groupPrint(k, kind) || !/^[nt]$/.test(mode) || !/^[01]$/.test(name) || !COUNT_RE.test(words) || !COUNT_RE.test(places) || !UUID_RE.test(id)) return null;
  const m = AT_RE.exec(at);
  if (m === null || parseCursorTimestamp(`${m[1]}Z`) === null) return null;
  return { namesOnly: mode === "n", key: { nameMatched: name === "1", words: Number(words), places: Number(places), at, id } };
}

export function encodePlacesCursor(k: Pick<SearchKeyParts, "query" | "fileText">, kind: SearchGroupKind, id: string, ord: number): string {
  return encodeKeysetCursor("p", [placesPrint(k, kind, id), String(ord)]);
}

export function decodePlacesCursor(raw: string, k: Pick<SearchKeyParts, "query" | "fileText">, kind: SearchGroupKind, id: string): number | null {
  const parts = decodeKeysetCursor(raw, "p", 2);
  if (parts === null || parts[0] !== placesPrint(k, kind, id) || !COUNT_RE.test(parts[1]!)) return null;
  return Number(parts[1]);
}

/** `words`: `placeWordsOf` the query. */
export function toPlaceDto(kind: SearchGroupKind, p: PlaceRow, words: readonly string[], cut: PlaceCut = PLAIN_CUT): SearchPlaceDto {
  let hitLength = 0;
  p.ps.forEach((at, i) => {
    if (at === p.p) hitLength = Math.max(hitLength, Array.from(words[i]!).length);
  });
  const snippet = buildSnippet({ win: p.win, lead: p.p - p.win_start, qlen: hitLength, winStart: p.win_start, bodyLen: p.body_len }, SNIPPET_MAX, cut.cost);
  const heading = cut.label(p.heading);
  if (kind === "note") return { sectionId: p.section_id!, heading: heading === "" ? null : heading, snippet };
  const part = p.section_id === null ? { kind: p.kind as PartKind, number: p.number! } : partOfId(p.section_id);
  return {
    sectionId: p.section_id ?? partId(p.kind!, p.number!),
    heading: null,
    ...(part === null ? {} : { part: { ...part, ...(heading === "" ? {} : { label: heading }) } }),
    snippet,
    ...(p.source === "ocr" ? { machineRecognized: true as const } : {}),
  };
}

function toNote(r: FoundNoteRow) {
  const access = accessFromListRow({ role: r.role, groupId: r.group_id, groupCanDelete: r.group_can_delete, groupCanManagePublicLink: r.group_can_manage_public_link });
  return toNoteDto({
    id: r.id, title: r.title, ownerId: r.owner_id, slug: r.slug, slugIsCustom: r.slug_is_custom, prevSlug: r.prev_slug, ownerHandle: r.owner_handle,
    createdAt: new Date(r.created_at), updatedAt: new Date(r.updated_at), lastEditedAt: r.last_edited_at === null ? null : new Date(r.last_edited_at),
    lastEditedAgentLabel: r.last_edited_agent_label, editorHandle: r.editor_handle, groupId: r.group_id, groupName: r.group_name, viewerFolderId: r.viewer_folder_id,
  }, access);
}

/** A word looked for both in titles and anywhere is one word to the reader. */
export function wordsFound(query: SearchQuery, indexes: readonly number[]): string[] {
  const wanted = wantedWordsOf(query);
  const out = new Map<string, string>();
  for (const i of indexes) if (!out.has(wanted[i]!.text.toLowerCase())) out.set(wanted[i]!.text.toLowerCase(), wanted[i]!.text);
  return [...out.values()];
}

function toResultDto(k: SearchKeyParts, group: FoundGroup, row: FoundNoteRow | FoundFileRow): SearchResultDto {
  const { kind } = group;
  const words = placeWordsOf(k.query);
  const rows = group.placesOf.get(row.id) ?? [];
  const found: SearchFound = {
    id: row.id,
    nameMatched: row.name_matched,
    words: wordsFound(k.query, row.word_indexes),
    places: rows.map(p => toPlaceDto(kind, p, words)),
    placeCount: row.places,
    nextPlaces: rows.length > 0 && row.places > rows.length ? encodePlacesCursor(k, kind, row.id, rows.at(-1)!.ord) : null,
  };
  if (kind === "note") return { kind, ...found, note: toNote(row as FoundNoteRow) };
  const f = row as FoundFileRow;
  const file = { name: uploadServedName(f.file_name, f.mime, f.id), mime: f.mime };
  const notePath = f.note_slug === null ? null : canonicalNotePath({ ownerHandle: f.note_owner_handle, groupId: f.note_group_id, slug: f.note_slug });
  if (kind === "attachment") return { kind, ...found, ...file, noteId: f.note_id!, noteTitle: f.note_title!, notePath: notePath! };
  return {
    kind, ...found, ...file,
    space: !f.member ? null : f.space_group_id === null ? { kind: "personal" } : { kind: "group", id: f.space_group_id, name: f.space_group_name! },
    viaNote: f.note_id === null ? null : { id: f.note_id, title: f.note_title!, path: notePath! },
  };
}

/** A kind that failed. `sent` as for `toSearchGroupDto`. */
export const failedGroupDto = (kind: SearchGroupKind, sent: string | null): SearchGroupDto => ({ kind, total: 0, results: [], nextCursor: sent, failed: true });

/** `sent`: the cursor this page was asked for with. */
export function toSearchGroupDto(k: SearchKeyParts, group: FoundGroup, sent: string | null): SearchGroupDto {
  const last = group.rows.at(-1);
  let nextCursor: string | null = null;
  if (group.more && last !== undefined) {
    nextCursor = encodeGroupCursor(k, group.kind, { namesOnly: group.namesOnly, key: { nameMatched: last.name_matched, words: last.words, places: last.places, at: last.at_key, id: last.id } });
  } else if (group.timedOut && !group.namesOnly) nextCursor = sent;
  return {
    kind: group.kind,
    total: group.total,
    results: group.rows.map(r => toResultDto(k, group, r)),
    nextCursor,
    ...(group.timedOut ? { timedOut: true as const } : {}),
  };
}

export function toSearchPlacesDto(k: Pick<SearchKeyParts, "query" | "fileText">, kind: SearchGroupKind, id: string, found: Exclude<FoundPlaces, { kind: "not_found" }>, sent: string | null): SearchPlacesDto {
  if (found.kind === "timed_out") return { places: [], nextCursor: sent, timedOut: true };
  const words = placeWordsOf(k.query);
  return {
    places: found.places.map(p => toPlaceDto(kind, p, words)),
    nextCursor: found.more ? encodePlacesCursor(k, kind, id, found.places.at(-1)!.ord) : null,
  };
}
