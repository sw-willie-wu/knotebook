/**
 * The statements of the grouped search: one per kind, each giving one row per document (a note, an attachment or a library
 * file). `documents` is the only place that decides what the reader may see; the text tables carry no permissions, so a
 * text row counts only when its document is in there.
 */
import { isSingleCharacter, UPLOAD_TYPES, type SearchGroupKind, type SearchQuery, type SearchWord } from "@knotebook/shared";
import { and, getTableName, inArray, sql, type SQL } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import { escapeLike } from "../db/like.js";
import { attachmentSegments, groupMembers, groupRoles, groups, noteReferences, noteSearchSections, noteSearchState, notes, spaceItemSegments, spaceItems, uploads } from "../db/schema.js";
import type { DbOrTx } from "../db/tx.js";
import { notesHavingAllTagsSql } from "../tags/queries.js";
import { visibleNoteBranches } from "./list-query.js";
import { SNIPPET_LEAD_CP, SNIPPET_TAIL_CP, usesTrigramPath } from "./search-sql.js";
import { ATTACHMENT_SOURCE, NOTE_SOURCE } from "./search-source.js";

/** Limits a search or list to these notes, and what it finds in library files to these files. Lower-case ids. */
export interface NotesWithin {
  noteIds: readonly string[];
  itemIds: readonly string[];
}

export interface SearchScope {
  userId: string;
  /** Only notes with every one of these tags; library files then count only through such a note. */
  tagIds: readonly string[];
  /** Only these notes and their attachments, and of the library files only `itemIds`. */
  within?: NotesWithin;
}

/** Values of the last row of a page, in the order the list is sorted by. */
export interface FoundPageKey {
  words: number;
  nameMatched: boolean;
  places: number;
  /** Microseconds, as PostgreSQL has them: a JS `Date` would skip rows. */
  at: string;
  id: string;
}

export interface FoundRow extends Record<string, unknown> {
  id: string;
  /** Places in `wantedWordsOf` of the words it has. */
  word_indexes: number[];
  words: number;
  name_matched: boolean;
  places: number;
  total: number;
  at_key: string;
}

/** The note columns of `visibleNoteBranches`, as a raw statement returns them. */
export interface FoundNoteRow extends FoundRow {
  title: string;
  owner_id: string | null;
  slug: string;
  slug_is_custom: boolean;
  prev_slug: string | null;
  owner_handle: string | null;
  created_at: string;
  updated_at: string;
  last_edited_at: string | null;
  last_edited_agent_label: string | null;
  editor_handle: string | null;
  group_id: string | null;
  group_name: string | null;
  group_can_delete: boolean | null;
  group_can_manage_public_link: boolean | null;
  viewer_folder_id: string | null;
  role: string;
}

/** The `note_*` columns are the attachment's note, or for a library file the note that shows it to a reader who isn't a member. */
export interface FoundFileRow extends FoundRow {
  file_name: string | null;
  mime: string;
  note_id: string | null;
  note_title: string | null;
  note_slug: string | null;
  note_owner_handle: string | null;
  note_group_id: string | null;
  /** The note that references a library file, for its members too. */
  citing_note_id: string | null;
  member: boolean;
  space_group_id: string | null;
  space_group_name: string | null;
}

export interface PlaceRow extends Record<string, unknown> {
  id: string;
  ord: number;
  section_id: string | null;
  heading: string;
  kind: string | null;
  number: number | null;
  source: string | null;
  /** Each word's 1-based position, 0 when absent, in the order of `placeWordsOf`. */
  ps: number[];
  p: number;
  win_start: number;
  win: string;
  body_len: number;
}

const FALSE = sql.raw("false");
const anyOf = (conds: readonly SQL[]): SQL => (conds.length === 0 ? FALSE : sql`(${sql.join([...conds], sql` or `)})`);
const uuids = (ids: readonly (string | null)[]): SQL => sql`${sql.param([...ids])}::uuid[]`;

export function wantedWordsOf(q: SearchQuery): SearchWord[] {
  const out = new Map<string, SearchWord>();
  for (const w of [...q.groups.flat(), ...q.ranking]) {
    const key = wordKey(w);
    if (!out.has(key)) out.set(key, w);
  }
  return [...out.values()];
}
const wordKey = (w: SearchWord): string => `${w.titleOnly === true ? "t" : "a"}:${w.text.toLowerCase()}`;

// Looking for a single character everywhere would read all the text, and nearly every part would be a place.
const countsOnlyBesideOthers = (q: SearchQuery, w: SearchWord): boolean => isSingleCharacter(w.text) && q.ranking.some(r => wordKey(r) === wordKey(w));

/** The words that make a part one of a document's places: not the title-only ones, and none that must be absent. */
export function placeWordsOf(q: SearchQuery): string[] {
  const out = new Map<string, string>();
  for (const w of wantedWordsOf(q)) if (!countsOnlyBesideOthers(q, w)) if (w.titleOnly !== true && !out.has(w.text.toLowerCase())) out.set(w.text.toLowerCase(), w.text);
  return [...out.values()];
}

export function readsText(q: SearchQuery): boolean {
  return textWordsOf(q).length > 0;
}

const isAscii = (t: string): boolean => /^[\x20-\x7e]*$/.test(t);
const isCaseless = (t: string): boolean => t.toLowerCase() === t && t.toUpperCase() === t;

// Each form finds the same parts as lower(word) in lower(text), except that a Kelvin sign or a dotted capital I in the text
// isn't taken for its ASCII letter by the "C" form. lower() of the default collation costs far more than the match itself.
type TextForm = "text" | "ascii" | "lower";
const formOf = (t: string): TextForm => (isCaseless(t) ? "text" : isAscii(t) ? "ascii" : "lower");
function foldedText(form: TextForm, text: SQL): SQL {
  if (form === "text") return text;
  return form === "ascii" ? sql`lower(${text} collate "C")` : sql`lower(${text})`;
}
const foldedWord = (t: string): SQL => (formOf(t) === "text" ? sql`${t}::text` : formOf(t) === "ascii" ? sql`${t.toLowerCase()}::text` : sql`lower(${t}::text)`);
const positionIn = (t: string, text: SQL): SQL => sql`position(${foldedWord(t)} in ${foldedText(formOf(t), text)})`;
/** Must stay the expression of the trigram indexes. */
const indexedMatch = (t: string, text: SQL): SQL => sql`lower(${text}) like lower(${`%${escapeLike(t)}%`}::text)`;

/** Names nobody gave: the web makes them up when a picture is pasted. */
const shownName = (name: SQL): SQL =>
  sql`(case when ${name} = 'image.png' or ${name} ~ '^pasted-image-[0-9]+([.][A-Za-z0-9_]+)?$' then '' else coalesce(${name}, '') end)`;

/** One media type stands for every kind of plain text, so there it says something only about a file whose name has no extension. */
function hasFileType(name: SQL, mime: SQL, exts: readonly string[]): SQL {
  const conds = exts.map(e => sql`lower(${name}) like ${`_%.${escapeLike(e)}`}::text`);
  const mimes = Object.entries(UPLOAD_TYPES).filter(([m, info]) => m !== "text/plain" && exts.some(e => info.exts.includes(e))).map(([m]) => m);
  if (mimes.length > 0) conds.push(sql`lower(split_part(${mime}, ';', 1)) = any(${sql.param(mimes)}::text[])`);
  if (exts.includes("txt")) conds.push(sql`(lower(split_part(${mime}, ';', 1)) = 'text/plain' and coalesce(${name}, '') !~ '.[.][^.]+$')`);
  return sql`coalesce(${anyOf(conds)}, false)`;
}

function fileTypeFilter(q: SearchQuery, name: SQL, mime: SQL): SQL {
  return sql`${q.fileTypes.length > 0 ? sql` and ${hasFileType(name, mime, q.fileTypes)}` : sql``}${
    q.excludedFileTypes.length > 0 ? sql` and not ${hasFileType(name, mime, q.excludedFileTypes)}` : sql``}`;
}

/**
 * `visible` and `d`: the documents of one kind the reader may see, with the name to compare as `name`. A library file is
 * seen by the members of its library, and by anyone who can see a note that references it from the same space: without the
 * space rule a note could show a file of a library its readers have no right to.
 */
function documents(db: DbOrTx, kind: SearchGroupKind, scope: SearchScope, q: SearchQuery): SQL {
  const { userId, tagIds, within } = scope;
  const { owned, shared, grouped } = visibleNoteBranches(db, userId, {
    extraWhere: and(notesHavingAllTagsSql(tagIds), within === undefined ? undefined : inArray(notes.id, [...within.noteIds])),
  });
  const visible = sql`"visible" as materialized ${unionAll(owned, shared, grouped)}`;
  if (kind === "note") return sql`${visible}, d as (select v."id", v."title" as name, v."updated_at" as at, v."id" as note_id from "visible" v)`;
  if (kind === "attachment") {
    return sql`${visible}, d as materialized (
      select u."id", ${shownName(sql`u."file_name"`)} as name, u."created_at" as at, v."id" as note_id, u."file_name", u."mime"
      from "visible" v
      inner join ${noteSearchState} st on st."note_id" = v."id"
      inner join ${uploads} u on u."note_id" = v."id" and u."id" = any(st."upload_ids")
      where true${fileTypeFilter(q, sql`u."file_name"`, sql`u."mime"`)})`;
  }
  const own = tagIds.length > 0 ? sql`` : sql`
      union all select i."id" from ${spaceItems} i where i."kind" = 'file' and i."owner_id" = ${userId}
      union all select i."id" from ${spaceItems} i inner join my_groups g on g."group_id" = i."group_id" where i."kind" = 'file'`;
  // The role rule must stay isSpaceLibraryMember.
  return sql`${visible}, my_groups as materialized (
      select gm."group_id" from ${groupMembers} gm inner join ${groupRoles} r on r."id" = gm."role_id"
      where gm."user_id" = ${userId} and (r."can_edit" or (r."can_manage_group" and r."can_read"))
    ), cited as materialized (
      select distinct on (i."id") i."id", v."id" as note_id
      from "visible" v
      inner join ${noteReferences} nr on nr."note_id" = v."id"
      inner join ${spaceItems} i on i."id" = nr."target_item_id"
      where i."kind" = 'file' and ((v."group_id" is not null and i."group_id" = v."group_id") or (v."group_id" is null and i."group_id" is null and i."owner_id" = v."owner_id"))
      order by i."id", v."updated_at" desc, v."id" desc
    ), d as materialized (
      select i."id", ${shownName(sql`i."file_name"`)} as name, i."created_at" as at, c.note_id, i."file_name", i."mime", i."group_id",
             (i."owner_id" is not distinct from ${userId}::uuid or coalesce(i."group_id" in (select "group_id" from my_groups), false)) as member
      from (select "id" from (select "id" from cited${own}) every_file group by "id") f
      inner join ${spaceItems} i on i."id" = f."id"
      left join cited c on c."id" = i."id"
      where true${within === undefined ? sql`` : sql` and i."id" = any(${uuids(within.itemIds)})`}${fileTypeFilter(q, sql`i."file_name"`, sql`i."mime"`)})`;
}

/** The text table of a kind, over the reader's documents; for attachments over the reader's notes, which the index starts with. */
function textSource(kind: SearchGroupKind): { from: SQL; id: SQL; text: SQL } {
  if (kind === "library") return { from: sql`${spaceItemSegments} s where s."source" <> 'none' and s."item_id" = any(array(select d."id" from d))`, id: sql`s."item_id"`, text: sql`s."text"` };
  const sourceKind = kind === "note" ? NOTE_SOURCE : ATTACHMENT_SOURCE;
  return {
    from: sql`${noteSearchSections} s where s."source_kind" = ${sourceKind} and s."note_id" = any(array(select v."id" from "visible" v))`,
    id: kind === "note" ? sql`s."note_id"` : sql`s."source_id"`,
    text: sql`s."body"`,
  };
}

/** `index`: let the trigram index find the parts; only when every word has trigrams. `scan`: read all the parts the reader can see. */
export type TextPath = "index" | "scan";

export interface FoundQueryInput {
  kind: SearchGroupKind;
  scope: SearchScope;
  query: SearchQuery;
  /** False: compare names only. */
  text: boolean;
  path: TextPath;
  after: FoundPageKey | null;
  limit: number;
}

const textWordsOf = (q: SearchQuery): string[] => [...placeWordsOf(q), ...q.excluded.filter(w => w.titleOnly !== true).map(w => w.text)];

/** Whether `path: "index"` is worth asking about. One word without trigrams makes the index useless for all of them. */
export function canUseIndex(q: SearchQuery): boolean {
  const words = textWordsOf(q);
  return words.length > 0 && words.every(usesTrigramPath);
}

/** One row, `common`: see `SearchGroupsTuning.scanShare`. */
export function buildCommonWordsProbe(db: DbOrTx, input: Pick<FoundQueryInput, "kind" | "scope" | "query"> & { scanShare: number; sampleBlocks: number }): SQL {
  const { kind, query, scanShare, sampleBlocks } = input;
  const library = kind === "library";
  const { text } = textSource(kind);
  const table = library ? spaceItemSegments : noteSearchSections;
  const readable = library ? sql`s."source" <> 'none' and s."item_id" in (select d."id" from d)` : sql`s."source_kind" = ${ATTACHMENT_SOURCE} and s."note_id" in (select v."id" from "visible" v)`;
  // By size and not by the planner's row count, which is missing until the table has been analyzed.
  const blocks = sql`greatest(pg_relation_size(${getTableName(table)}::regclass) / current_setting('block_size')::int, 1)`;
  // A fixed seed, so that the pages of one search are read the same way.
  return sql`with ${documents(db, kind, input.scope, query)}
    select count(*) filter (where ${anyOf(textWordsOf(query).map(t => sql`${positionIn(t, text)} > 0`))}) >= count(*) * ${scanShare}::float8 as common
    from ${table} s tablesample system (least(100, 100.0 * ${sampleBlocks}::int / ${blocks})) repeatable (1) where ${readable}`;
}

/** One row per text part with any of the words: `id`, and `h0`, `h1`, … for which. The first `wantedCount` words are looked for, the rest excluded. */
function textHits(input: FoundQueryInput, words: readonly SearchWord[], wantedCount: number): SQL {
  const src = textSource(input.kind);
  const texts = textWordsOf(input.query);
  const lookedFor = words.filter(w => w.titleOnly !== true).map(w => w.text);
  const indexed = input.path === "index";
  const forms = indexed ? (["lower"] as const) : (["text", "ascii", "lower"] as const).filter(f => lookedFor.some(t => formOf(t) === f));
  // One indexed word needs no second look: every row that comes out of the condition has it.
  const only = indexed && lookedFor.length === 1;
  const col = (f: TextForm): SQL => sql`t.${sql.identifier(f)}`;
  const hit = (w: SearchWord): SQL => {
    if (w.titleOnly === true) return FALSE;
    if (only) return sql.raw("true");
    if (indexed) return sql`${col("lower")} like lower(${`%${escapeLike(w.text)}%`}::text)`;
    return sql`position(${foldedWord(w.text)} in ${col(formOf(w.text))}) > 0`;
  };
  const cols = only ? sql`` : sql`, ${sql.join(forms.map(f => sql`${foldedText(f, src.text)} as ${sql.identifier(f)}`), sql`, `)}`;
  // Both `offset 0` keep PostgreSQL from folding the levels together, which would lower-case each part once per word again.
  return sql`select x."id", ${hitCols(words, (_, i) => sql`x.${h(i)}`)} from (
      select t."id", ${hitCols(words, hit)} from (
        select ${src.id} as "id"${cols} from ${src.from}${indexed ? sql` and ${anyOf(texts.map(t => indexedMatch(t, src.text)))}` : sql``} offset 0
      ) t offset 0
    ) x where ${anyOf(words.flatMap((w, i) => (i < wantedCount && countsOnlyBesideOthers(input.query, w) ? [] : [sql`x.${h(i)}`])))}`;
}

const h = (i: number): SQL => sql`${sql.identifier(`h${i}`)}`;
const hitCols = (words: readonly SearchWord[], of: (w: SearchWord, i: number) => SQL): SQL => sql.join(words.map((w, i) => sql`${of(w, i)} as ${h(i)}`), sql`, `);

const NOTE_COLUMNS = sql.raw(
  `v."title", v."owner_id", v."slug", v."slug_is_custom", v."prev_slug", v."owner_handle", v."created_at", v."updated_at", v."last_edited_at", v."last_edited_agent_label",
     v."handle" as editor_handle, v."group_id", v."group_name", v."group_can_delete", v."group_can_manage_public_link", v."viewer_folder_id", v."role"`,
);
const FILE_NOTE_COLUMNS = sql.raw(`v."id" as note_id, v."title" as note_title, v."slug" as note_slug, v."owner_handle" as note_owner_handle, v."group_id" as note_group_id`);

function detailsOf(kind: SearchGroupKind): { cols: SQL; join: SQL } {
  if (kind === "note") return { cols: NOTE_COLUMNS, join: sql`inner join "visible" v on v."id" = p."id"` };
  if (kind === "attachment") {
    return {
      cols: sql`d."file_name", d."mime", ${FILE_NOTE_COLUMNS}, null::uuid as citing_note_id, false as member, null::uuid as space_group_id, null::text as space_group_name`,
      join: sql`inner join d on d."id" = p."id" inner join "visible" v on v."id" = d.note_id`,
    };
  }
  // Neither the library's name nor the note is given to someone who has no use for it.
  return {
    cols: sql`d."file_name", d."mime", ${FILE_NOTE_COLUMNS}, d.note_id as citing_note_id, d.member, g."id" as space_group_id, g."name" as space_group_name`,
    join: sql`inner join d on d."id" = p."id" left join "visible" v on v."id" = d.note_id and not d.member left join ${groups} g on g."id" = d."group_id" and d.member`,
  };
}

const ORDER = sql.raw(`p.words desc, p.name_matched desc, p.places desc, p.at desc, p."id" desc`);

/**
 * A page of one kind and how many there are in all, at most `limit` + 1 rows. Name rows and text rows are put together and
 * grouped rather than joined: PostgreSQL expects one document where there are thousands, and a join becomes a nested loop.
 */
export function buildFoundQuery(db: DbOrTx, input: FoundQueryInput): SQL {
  const { kind, query, after } = input;
  const wanted = wantedWordsOf(query);
  const words: SearchWord[] = [...wanted, ...query.excluded];
  const withText = input.text && readsText(query);
  const col = (i: number): SQL => sql`r.${h(i)}`;
  const anyWanted = anyOf(wanted.map((_, i) => col(i)));
  const names = words.length === 0 ? sql`` : sql`, ${hitCols(words, w => sql`position(lower(${w.text}::text) in lower(d.name)) > 0`)}`;
  // With only a file type to go by, a list of pasted pictures helps nobody.
  const named = wanted.length === 0 ? sql` where d.name <> ''` : sql``;
  const rows = sql`select d."id", d.at, true as is_name${names} from d${named}${withText ? sql`
    union all select y."id", null::timestamptz, false, ${sql.join(words.map((_, i) => sql`y.${h(i)}`), sql`, `)} from (${textHits(input, words, wanted.length)}) y` : sql``}`;
  const indexOf = new Map(wanted.map((w, i) => [wordKey(w), i]));
  const met = query.groups.map(g => anyOf(g.map(w => sql`a.${h(indexOf.get(wordKey(w))!)}`)));
  const absent = query.excluded.map((_, i) => sql`not a.${h(wanted.length + i)}`);
  const { cols, join } = detailsOf(kind);
  return sql`with ${documents(db, kind, input.scope, query)}, a as (
      select r."id", max(r.at) as at, bool_or(r.is_name) as is_document, bool_or(r.is_name and ${anyWanted}) as name_matched,
             (count(*) filter (where not r.is_name and ${anyWanted}))::int as places${words.length === 0 ? sql`` : sql`, ${sql.join(words.map((_, i) => sql`bool_or(${col(i)}) as ${h(i)}`), sql`, `)}`}
      from (${rows}) r group by r."id"
    ), matched as (
      select a."id", a.at, a.name_matched, a.places, (0${sql.join(wanted.map((_, i) => sql` + a.${h(i)}::int`), sql``)}) as words, (count(*) over ())::int as total,
             array_remove(array[${sql.join(wanted.map((_, i) => sql`case when a.${h(i)} then ${sql.raw(String(i))} end`), sql`, `)}]::int[], null) as word_indexes
      from a where ${sql.join([sql`a.is_document`, ...met, ...absent], sql` and `)}
    ), p as (
      select * from matched p${after === null ? sql`` : sql`
      where (p.words, p.name_matched, p.places, p.at, p."id") < (${after.words}::int, ${after.nameMatched}::boolean, ${after.places}::int, ${after.at}::timestamptz, ${after.id}::uuid)`}
      order by ${ORDER} limit ${input.limit + 1}
    )
    select p."id", p.word_indexes, p.words, p.name_matched, p.places, p.total, to_char(p.at at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"') as at_key, ${cols}
    from p ${join} order by ${ORDER}`;
}

/** `file_name` and `mime` are null for a note; for a library file `note_id` is the note that references it, for its members too. */
export interface DocumentRow extends Record<string, unknown> {
  id: string;
  note_id: string | null;
  file_name: string | null;
  mime: string | null;
}

/** One document if the reader may see it. */
export function buildDocumentQuery(db: DbOrTx, kind: SearchGroupKind, scope: SearchScope, id: string): SQL {
  const none: SearchQuery = { groups: [], ranking: [], excluded: [], fileTypes: [], excludedFileTypes: [] };
  const file = kind === "note" ? sql`null::text as file_name, null::text as mime` : sql`d."file_name", d."mime"`;
  return sql`with ${documents(db, kind, scope, none)} select d."id", d.note_id, ${file} from d where d."id" = ${id}::uuid limit 1`;
}

export interface PlacesQueryInput {
  kind: SearchGroupKind;
  /** Documents the reader has been found to see, with an attachment's note. */
  docs: ReadonlyArray<{ id: string; noteId: string | null }>;
  /** From `placeWordsOf`, at least one. */
  words: readonly string[];
  afterOrd: number | null;
  /** Per document. */
  limit: number;
}

/** The first parts of each document that have any of the words, in reading order, with the text around the first hit. */
export function buildPlacesQuery(input: PlacesQueryInput): SQL {
  const { kind, words } = input;
  const library = kind === "library";
  const text = library ? sql`s."text"` : sql`s."body"`;
  const positions = words.map(t => positionIn(t, text));
  const longest = Math.max(...words.map(t => Array.from(t).length));
  const from = library
    ? sql`${spaceItemSegments} s where s."item_id" = q.id and s."source" <> 'none'`
    : kind === "attachment"
      ? sql`${noteSearchSections} s where s."note_id" = q.note_id and s."source_kind" = ${ATTACHMENT_SOURCE} and s."source_id" = q.id`
      : sql`${noteSearchSections} s where s."note_id" = q.id and s."source_kind" = ${NOTE_SOURCE}`;
  const cols = library
    ? sql`null::text as section_id, s."label" as heading, s."kind", s."number", s."source"`
    : sql`s."section_id", s."heading", null::text as kind, null::int as number, null::text as source`;
  // The search table doesn't say whether a part's text was recognised from a picture.
  const read = kind === "attachment" ? sql`left join ${attachmentSegments} a on a."upload_id" = y.id and a."ord" = y."ord"` : sql``;
  return sql`select y.id, y."ord", y.section_id, y.heading, y.kind, y.number, ${kind === "attachment" ? sql`a."source"` : sql`y.source`} as source, y.ps, y.p,
      greatest(y.p - ${SNIPPET_LEAD_CP}, 1) as win_start,
      substr(y.body, greatest(y.p - ${SNIPPET_LEAD_CP}, 1), ${SNIPPET_LEAD_CP + longest + SNIPPET_TAIL_CP}) as win,
      char_length(y.body) as body_len
    from (
      select q.id, x.*, (select min(n) from unnest(x.ps) n where n > 0) as p
      from unnest(${uuids(input.docs.map(d => d.id))}, ${uuids(input.docs.map(d => d.noteId))}) as q(id, note_id)
      cross join lateral (
        select s."ord", ${cols}, ${text} as body, array[${sql.join(positions, sql`, `)}] as ps
        from ${from}${input.afterOrd === null ? sql`` : sql` and s."ord" > ${input.afterOrd}`} and ${anyOf(positions.map(p => sql`${p} > 0`))}
        order by s."ord" limit ${input.limit}
      ) x
    ) y ${read}
    order by y.id, y."ord"`;
}
