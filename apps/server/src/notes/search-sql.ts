/**
 * #93: builds the full-text search queries (builds only, never runs them). Moved here from `mcp/queries.ts` and
 * extended; MCP and REST both use it through `searchNotesForUser` in `notes/search-query.ts`.
 * The two drizzle pitfalls in the `mcp/queries.ts` header apply here too: branch selects are single-use, so the three
 * are built fresh for every query, and a set operation's ORDER BY only takes output column names, so rank is
 * `.as("rank")` first.
 * The query string is never used as a raw LIKE pattern: the body trigram path escapes it with `escapeLike`.
 *
 * Matching: title `position(lower(q) in lower(title)) > 0`; body `EXISTS (… note_search_sections … <bodyMatch>)`, where
 * `bodyMatch` is the trigram-friendly LIKE or `position(lower(q) in lower(body)) > 0` depending on `usesTrigramPath(q)`
 * (the two forms are equivalent). Title and body are ORed into one `extraWhere` for `visibleNoteBranches`, so each of the
 * three branches carries the same correlated subquery. Index rows carry no permissions: **visibility comes only from
 * the three-branch union**. `body_hit` and WHERE each evaluate the same EXISTS (a branch's WHERE can't reference its own
 * output aliases).
 * rank: title equals the query 0, title starts with it 1, title contains it 2, body only 3.
 *
 * #399: a query with one keyword uses `buildNoteSearchQuery` / `buildSearchMatchesQuery` unchanged (the golden SQL pins
 * them); two or more keywords use the `MultiTerm` builders below, which keep the same visibility, body-match forms and
 * keyset shape and only change what counts as a match and how rows and sections are ranked.
 *
 * The second (matches) statement takes only the ids on the first statement's page whose `body_hit` is true (a list the
 * server built itself) and passes them with `inArray`. **Do not** write `` sql`= ANY(${ids})` ``: drizzle expands a JS
 * array in an sql template into `($1, $2, …)`, and `ANY(($1,$2))` is an error.
 * Up to `SEARCH_MATCHES_PER_NOTE` matches per note: the note's own sections in `ord` order, then attachment rows by
 * (`source_id`, `ord`), then referenced file text by (item, `ord`), then referenced file names; the window is 40 code
 * points before the hit, the hit and 160 after (a PG character is a code point); the snippet is picked in JS
 * (`notes/search-snippet.ts`).
 *
 * #664: attachment rows are read only with `includeAttachments` and, like note rows, carry no permissions of their own.
 * Referenced library file names of the note's own space are matched on every site, at query time (they have no index rows).
 * #712: with `includeAttachments` the extracted text of those files (`space_item_segments`) matches too, also at query
 * time, so a removed reference, deleted file or moved note stops matching at once.
 */
import { SEARCH_TERMS_MAX, type SearchTermsMode } from "@knotebook/shared";
import { and, asc, desc, eq, inArray, or, sql, type SQL, type SQLWrapper } from "drizzle-orm";
import { unionAll } from "drizzle-orm/pg-core";
import type { DbOrTx } from "../db/tx.js";
import { escapeLike } from "../db/like.js";
import { pgErrorSummary } from "../db/pg-errors.js";
import { attachmentSegments, noteReferences, noteSearchSections, notes, spaceItemSegments, spaceItems, uploads } from "../db/schema.js";
import { notesHavingAllTagsSql } from "../tags/queries.js";
import { visibleNoteBranches } from "./list-query.js";
import { ATTACHMENT_SOURCE } from "./search-source.js";

/**
 * Whether the database's pg_trgm extracts trigrams from CJK text. pg_trgm decides what is a word character from the
 * database's `LC_CTYPE`: under a UTF-8 locale CJK characters yield trigrams, under `C` only ASCII letters and digits do.
 * Set once at startup by `initCjkTrigramMode`. Until then (or if the probe fails) it is false: queries without 3 ASCII letters or
 * digits in a row keep the `position()` form, which is never slower than before, and ASCII queries still use the index on any locale.
 */
let cjkYieldsTrigrams = false;

export function setCjkYieldsTrigrams(value: boolean): void {
  cjkYieldsTrigrams = value;
}

/** Three CJK characters (built from code points: the source tree keeps CJK string literals out of src/). */
const CJK_SAMPLE = String.fromCodePoint(0x8cc7, 0x6599, 0x5eab);

/** Asks the database itself whether `show_trgm` returns trigrams for CJK text. */
export async function probeCjkTrigrams(db: DbOrTx): Promise<boolean> {
  const res = await db.execute<{ ok: boolean }>(sql`select coalesce(array_length(show_trgm(${CJK_SAMPLE}::text), 1), 0) > 0 as ok`);
  return res.rows[0]?.ok === true;
}

/** The logger shape `initCjkTrigramMode` needs (pino and Fastify loggers fit). */
export type SearchModeLog = { info(obj: object, msg: string): void; warn(obj: object, msg: string): void };

/**
 * Startup step: probes the database and sets the routing mode. A failed probe keeps the fallback mode and never stops the
 * server; only the SQLSTATE and constraint name are logged, never the error body.
 */
export async function initCjkTrigramMode(db: DbOrTx, log: SearchModeLog): Promise<void> {
  try {
    const yields = await probeCjkTrigrams(db);
    setCjkYieldsTrigrams(yields);
    log.info({ cjkYieldsTrigrams: yields }, yields ? "search: queries with 3 letters or digits in a row use the trigram index" : "search: queries without 3 ASCII letters or digits in a row keep the position() form");
  } catch (err) {
    setCjkYieldsTrigrams(false);
    log.warn({ ...pgErrorSummary(err) }, "search: could not check pg_trgm CJK support, continuing with the fallback (queries without 3 ASCII letters or digits in a row keep the position() form)");
  }
}

/**
 * Picks the body match form. A query with a run of 3+ characters that yield trigrams uses
 * `lower(body) LIKE lower('%' || escapeLike(q) || '%')`, which can use `nss_body_trgm_idx`; anything else uses
 * `position(...)`. Both forms return the same rows (deterministic collation, UTF8), so a wrong guess only costs speed:
 * a query with no trigrams makes the index useless, so LIKE seq-scans and is slower than position().
 * Which characters yield trigrams depends on the database's `LC_CTYPE` (see `cjkYieldsTrigrams`): alphabetic characters and decimal digits
 * under a UTF-8 locale, only ASCII letters and digits under `C`.
 */
export function usesTrigramPath(q: string): boolean {
  return (cjkYieldsTrigrams ? /[\p{Alphabetic}\p{Nd}]{3}/u : /[A-Za-z0-9]{3}/).test(q);
}

export const SEARCH_MATCHES_PER_NOTE = 3;
export const SNIPPET_LEAD_CP = 40;
export const SNIPPET_TAIL_CP = 160;

/** `updatedAtKey` is pg's own microsecond text: JS `Date` has milliseconds, so truncating would skip rows (`list_notes` in `mcp/queries.ts` uses a reduced-precision sort key, which can't be copied here: it would change the shared ORDER BY). */
export interface SearchPageKey {
  rank: number;
  updatedAtKey: string;
  id: string;
}

export interface NoteSearchQueryOpts {
  userId: string;
  query: string;
  limit: number;
  bodyOnly?: boolean;
  /** Only notes carrying every one of these tags; the caller has already checked the ids belong to a space they are in. */
  tagIds?: readonly string[];
  page?: { after: SearchPageKey | null };
  includeAttachments?: boolean;
  /** Only these notes; an empty list matches nothing. */
  noteIds?: readonly string[];
  /** Only these library files count as referenced files, for their name and their text; an empty list leaves none. */
  itemIds?: readonly string[];
}

/** Limits a search or list to these notes, and what it finds in library files to these files. Lower-case ids. */
export interface NotesWithin {
  noteIds: readonly string[];
  itemIds: readonly string[];
}

const onlyNotes = (noteIds: readonly string[] | undefined): SQL | undefined => (noteIds === undefined ? undefined : inArray(notes.id, [...noteIds]));
const andOnlyItems = (itemIds: readonly string[] | undefined): SQL => (itemIds === undefined ? sql`` : sql` and ${inArray(spaceItems.id, [...itemIds])}`);

/**
 * A referenced library file counts only when it is in the note's own space. Every statement uses this one fragment: the
 * matches statements need it as well, or a note that hits otherwise would return a file name from a space whose library
 * the reader may not be a member of. The same goes for `itemIds`, which every caller has to hand on.
 */
function referenceInNoteSpace(noteGroupId: SQLWrapper, noteOwnerId: SQLWrapper, itemIds: readonly string[] | undefined): SQL {
  return sql`${spaceItems.kind} = 'file' and ${spaceItems.fileName} is not null and ${sameSpace(noteGroupId, noteOwnerId)}${andOnlyItems(itemIds)}`;
}

/** The same space rule for a match on a referenced file's text, which needs no file name. */
function fileInNoteSpace(noteGroupId: SQLWrapper, noteOwnerId: SQLWrapper, itemIds: readonly string[] | undefined): SQL {
  return sql`${spaceItems.kind} = 'file' and ${sameSpace(noteGroupId, noteOwnerId)}${andOnlyItems(itemIds)}`;
}

function sameSpace(noteGroupId: SQLWrapper, noteOwnerId: SQLWrapper): SQL {
  return sql`((${noteGroupId} is not null and ${spaceItems.groupId} = ${noteGroupId}) or (${noteGroupId} is null and ${spaceItems.groupId} is null and ${spaceItems.ownerId} = ${noteOwnerId}))`;
}

const andNoteRowsOnly = (includeAttachments: boolean | undefined): SQL =>
  includeAttachments === true ? sql`` : sql` and ${noteSearchSections.sourceKind} = 'note'`;

const fileNameMatches = (q: string): SQL => sql`position(lower(${q}) in lower(${spaceItems.fileName})) > 0`;

export function buildNoteSearchQuery(db: DbOrTx, opts: NoteSearchQueryOpts) {
  if (opts.includeAttachments === true) return buildConfiguredNoteSearchQuery(db, opts);
  const q = opts.query;
  const titleHit = sql`position(lower(${q}) in lower(${notes.title})) > 0`;
  // The pattern is escaped in JS and lower()ed in PG. lower() never creates or changes `\`, `%` or `_`, so this equals
  // escaping after lower(), and the SQL carries no backslash literal (unaffected by standard_conforming_strings).
  // The title match stays on position(): it is ORed with the EXISTS, so it can only be a Filter and no index would help
  // (hence no title trigram index).
  const bodyMatch = usesTrigramPath(q)
    ? sql`lower(${noteSearchSections.body}) like lower(${"%" + escapeLike(q) + "%"})`
    : sql`position(lower(${q}) in lower(${noteSearchSections.body})) > 0`;
  const sectionHit = sql`exists (select 1 from ${noteSearchSections} where ${noteSearchSections.noteId} = ${notes.id}${andNoteRowsOnly(opts.includeAttachments)} and ${bodyMatch})`;
  const referenceHit = sql`exists (select 1 from ${noteReferences} inner join ${spaceItems} on ${spaceItems.id} = ${noteReferences.targetItemId} where ${noteReferences.noteId} = ${notes.id} and ${referenceInNoteSpace(notes.groupId, notes.ownerId, opts.itemIds)} and ${fileNameMatches(q)})`;
  const bodyHit = sql`(${sectionHit} or ${referenceHit})`;
  // WHERE can't reference output aliases, so rank is re-embedded unaliased.
  const rankExpr = sql<number>`case
    when lower(${notes.title}) = lower(${q}) then 0
    when position(lower(${q}) in lower(${notes.title})) = 1 then 1
    when ${titleHit} then 2
    else 3 end`;
  const rank = sql<number>`${rankExpr}`.as("rank");
  const titleHitCol = sql<boolean>`${titleHit}`.as("title_hit");
  const bodyHitCol = sql<boolean>`${bodyHit}`.as("body_hit");
  const page = opts.page;
  const after = page?.after ?? null;
  // Directions differ (rank asc, updated_at desc, id desc), so no row-value comparison. Build with drizzle's or(…, and(…)): a bare sql with `or (…)` inside and() renders `match and rank > r or (…)` and AND would bind first.
  const keysetCond =
    after === null
      ? undefined
      : or(
          sql`${rankExpr} > ${after.rank}`,
          and(sql`${rankExpr} = ${after.rank}`, sql`(${notes.updatedAt}, ${notes.id}) < (${after.updatedAtKey}::timestamptz, ${after.id}::uuid)`),
        );
  const updatedAtKey = sql<string>`to_char(${notes.updatedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as("updated_at_key");
  const { owned, shared, grouped } = visibleNoteBranches(db, opts.userId, {
    extraWhere: and(opts.bodyOnly === true ? bodyHit : or(titleHit, bodyHit), keysetCond, notesHavingAllTagsSql(opts.tagIds ?? []), onlyNotes(opts.noteIds)),
    extra: { rank, titleHit: titleHitCol, bodyHit: bodyHitCol, ...(page !== undefined ? { updatedAtKey } : {}) },
  });
  return unionAll(owned, shared, grouped)
    .orderBy(asc(rank), desc(notes.updatedAt), desc(notes.id))
    .limit(opts.limit + 1);
}

function visibleNotesCte(db: DbOrTx, opts: Pick<NoteSearchQueryOpts, "userId" | "tagIds" | "noteIds">) {
  const { owned, shared, grouped } = visibleNoteBranches(db, opts.userId, {
    extraWhere: and(notesHavingAllTagsSql(opts.tagIds ?? []), onlyNotes(opts.noteIds)),
  });
  return db.$with("visible").as(unionAll(owned, shared, grouped));
}

type VisibleNotesCte = ReturnType<typeof visibleNotesCte>;

/** `visible.groupId` is an aliased field and renders as a bare `"group_id"`, which next to `space_items` is ambiguous or binds to it. */
const visibleGroupIdOf = (visible: VisibleNotesCte): SQL => sql`${visible}.${sql.identifier("group_id")}`;

/** The distinct same-space files referenced by visible notes; text is tested over these so each file is read once per keyword. */
function referencedFilesCte(db: DbOrTx, visible: VisibleNotesCte, itemIds: readonly string[] | undefined) {
  return db.$with("ref_items").as(
    db
      .selectDistinct({ itemId: sql<string>`${spaceItems.id}`.as("item_id") })
      .from(visible)
      .innerJoin(noteReferences, eq(noteReferences.noteId, visible.id))
      .innerJoin(spaceItems, eq(spaceItems.id, noteReferences.targetItemId))
      .where(fileInNoteSpace(visibleGroupIdOf(visible), visible.ownerId, itemIds)),
  );
}

// Without trigrams no index helps, and offset 0 keeps PostgreSQL 17 from turning the EXISTS into one scan of every
// file's text, referenced or not.
const segmentFence = (t: string): SQL => (usesTrigramPath(t) ? sql`` : sql` offset 0`);

// Uncorrelated and limited to the reader's files so that the cost follows what the reader can see: a correlated EXISTS
// is hashed into a recheck of every matching part on the site.
const fileTextInAny = (t: string, refItems: ReturnType<typeof referencedFilesCte>, refItemId: SQL): SQL =>
  sql`${refItemId} in (select s."item_id" from ${spaceItemSegments} s where s."item_id" = any(array(select "item_id" from ${refItems})) and s."source" <> 'none' and ${bodyMatchesTerm(t, sql`s."text"`)})`;

/**
 * The one-keyword statement on a site with the extractor. Visibility runs once in `visible`, and `ref_text_hits` tests
 * each distinct same-space file referenced by a visible note once: a per-note EXISTS can't become a hashed SubPlan (the
 * space rule is an OR on the note's columns), so a file referenced by N notes would be read N times.
 * PostgreSQL materializes `visible` and `ref_text_hits` because each is referenced more than once (`body_hit` repeats
 * the WHERE's EXISTS).
 */
function buildConfiguredNoteSearchQuery(db: DbOrTx, opts: NoteSearchQueryOpts) {
  const q = opts.query;
  const visible = visibleNotesCte(db, opts);
  const visibleGroupId = visibleGroupIdOf(visible);
  const refItems = referencedFilesCte(db, visible, opts.itemIds);
  const refItemId = sql`${refItems}.${sql.identifier("item_id")}`;
  const refTextHits = db.$with("ref_text_hits").as(
    db
      .select({ itemId: sql<string>`${refItemId}`.as("item_id") })
      .from(refItems)
      .where(sql`exists (select 1 from ${spaceItemSegments} s where s."item_id" = ${refItemId} and s."source" <> 'none' and ${bodyMatchesTerm(q, sql`s."text"`)}${segmentFence(q)})`),
  );
  const titleHit = sql`position(lower(${q}) in lower(${visible.title})) > 0`;
  const sectionHit = sql`exists (select 1 from ${noteSearchSections} where ${noteSearchSections.noteId} = ${visible.id} and ${bodyMatchesTerm(q, sql`${noteSearchSections.body}`)})`;
  const refNameHit = sql`exists (select 1 from ${noteReferences} inner join ${spaceItems} on ${spaceItems.id} = ${noteReferences.targetItemId} where ${noteReferences.noteId} = ${visible.id} and ${referenceInNoteSpace(visibleGroupId, visible.ownerId, opts.itemIds)} and ${fileNameMatches(q)})`;
  // The space is checked again here: a file can be in ref_text_hits through a same-space note and also be referenced by
  // a note that has since moved to another space.
  const refTextHit = sql`exists (select 1 from ${noteReferences} inner join ${spaceItems} on ${spaceItems.id} = ${noteReferences.targetItemId} where ${noteReferences.noteId} = ${visible.id} and ${fileInNoteSpace(visibleGroupId, visible.ownerId, opts.itemIds)} and ${spaceItems.id} in (select ${sql.identifier("item_id")} from ${refTextHits}))`;
  const bodyHit = sql`(${sectionHit} or ${refNameHit} or ${refTextHit})`;
  const rankExpr = sql<number>`case
    when lower(${visible.title}) = lower(${q}) then 0
    when position(lower(${q}) in lower(${visible.title})) = 1 then 1
    when ${titleHit} then 2
    else 3 end`;
  const rank = sql<number>`${rankExpr}`.as("rank");
  const titleHitCol = sql<boolean>`${titleHit}`.as("title_hit");
  const bodyHitCol = sql<boolean>`${bodyHit}`.as("body_hit");
  const page = opts.page;
  const after = page?.after ?? null;
  const keysetCond =
    after === null
      ? undefined
      : or(
          sql`${rankExpr} > ${after.rank}`,
          and(sql`${rankExpr} = ${after.rank}`, sql`(${visible.updatedAt}, ${visible.id}) < (${after.updatedAtKey}::timestamptz, ${after.id}::uuid)`),
        );
  const updatedAtKey = sql<string>`to_char(${visible.updatedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as("updated_at_key");

  return db
    .with(visible, refItems, refTextHits)
    .select({
      id: visible.id,
      title: visible.title,
      ownerId: visible.ownerId,
      slug: visible.slug,
      slugIsCustom: visible.slugIsCustom,
      prevSlug: visible.prevSlug,
      ownerHandle: visible.ownerHandle,
      createdAt: visible.createdAt,
      updatedAt: visible.updatedAt,
      lastEditedAt: visible.lastEditedAt,
      lastEditedAgentLabel: visible.lastEditedAgentLabel,
      editorHandle: visible.editorHandle,
      groupId: visible.groupId,
      groupName: visible.groupName,
      groupCanDelete: visible.groupCanDelete,
      groupCanManagePublicLink: visible.groupCanManagePublicLink,
      viewerFolderId: visible.viewerFolderId,
      rank,
      titleHit: titleHitCol,
      bodyHit: bodyHitCol,
      ...(page !== undefined ? { updatedAtKey } : {}),
      role: visible.role,
    })
    .from(visible)
    .where(and(opts.bodyOnly === true ? bodyHit : or(titleHit, bodyHit), keysetCond))
    .orderBy(asc(sql.raw('"rank"')), desc(visible.updatedAt), desc(visible.id))
    .limit(opts.limit + 1);
}

/** `termHits` is set only by the multi-keyword query: per keyword, in query order, whether the note contains it. */
export type NoteSearchRow = Awaited<ReturnType<typeof buildNoteSearchQuery>>[number] & { termHits?: boolean[] };

export type SearchMatchRow = {
  note_id: string;
  section_id: string;
  ord: number;
  heading: string;
  p: number;
  win_start: number;
  win: string;
  body_len: number;
  /** Multi-keyword query only: each keyword's 1-based position in the body (0 = absent), in query order. */
  ps?: number[];
  /** `note`, the attachment source, `reference` for a referenced file name, or `reference_text` for a part of its text. */
  source_kind: string;
  source_id: string | null;
  att_name: string | null;
  att_mime: string | null;
  att_kind: string | null;
  att_number: number | null;
  att_source: string | null;
  ref_item_id: string | null;
  ref_name: string | null;
} & Record<string, unknown>;

export const REFERENCE_MATCH_SOURCE = "reference";
export const REFERENCE_SECTION_ID = "_refs";
export const REFERENCE_TEXT_MATCH_SOURCE = "reference_text";

const MATCH_COLUMNS = sql.raw(
  "note_id, section_id, ord, heading, p, source_kind, source_id, att_name, att_mime, att_kind, att_number, att_source, ref_item_id, ref_name",
);

/**
 * The candidates of the matches statements with their source rank: note 0, attachment 1, file name 2, or 3 when the
 * referenced file text (rank 2, from `refTextHitRows`) is in the statement too. Attachment rows use inner joins and
 * require the upload to belong to the row's note, so a row that doesn't line up gives no match rather than another
 * note's file name.
 */
function matchSources(ids: string[], includeAttachments: boolean | undefined, itemIds: readonly string[] | undefined): SQL {
  const nss = noteSearchSections;
  const noteRows = sql`select ${nss.noteId} as note_id, ${nss.sectionId} as section_id, ${nss.ord} as ord, ${nss.heading} as heading, ${nss.body} as body,
           0 as src_rank, ${nss.sourceKind} as source_kind, ${nss.sourceId} as source_id,
           null::text as att_name, null::text as att_mime, null::text as att_kind, null::integer as att_number, null::text as att_source,
           null::uuid as ref_item_id, null::text as ref_name${includeAttachments === true ? sql`, ${nss.id} as row_id` : sql``}
    from ${nss}
    where ${inArray(nss.noteId, ids)} and ${nss.sourceKind} = 'note'`;
  const attachmentRows = sql`select ${nss.noteId}, ${nss.sectionId}, ${nss.ord}, ${nss.heading}, ${nss.body},
           1, ${nss.sourceKind}, ${nss.sourceId},
           ${uploads.fileName}, ${uploads.mime}, ${attachmentSegments.kind}, ${attachmentSegments.number}, ${attachmentSegments.source},
           null::uuid, null::text, ${nss.id}
    from ${nss}
    inner join ${uploads} on ${uploads.id} = ${nss.sourceId} and ${uploads.noteId} = ${nss.noteId}
    inner join ${attachmentSegments} on ${attachmentSegments.uploadId} = ${nss.sourceId} and ${attachmentSegments.ord} = ${nss.ord}
    where ${inArray(nss.noteId, ids)} and ${nss.sourceKind} = ${ATTACHMENT_SOURCE}`;
  const referenceRows = sql`select ${noteReferences.noteId}, ${REFERENCE_SECTION_ID}::text, 0, ''::text, ${spaceItems.fileName},
           ${sql.raw(includeAttachments === true ? "3" : "2")}, ${REFERENCE_MATCH_SOURCE}::text, null::uuid,
           null::text, null::text, null::text, null::integer, null::text,
           ${spaceItems.id}, ${spaceItems.fileName}${includeAttachments === true ? sql`, null::bigint` : sql``}
    from ${noteReferences}
    inner join ${spaceItems} on ${spaceItems.id} = ${noteReferences.targetItemId}
    inner join ${notes} on ${notes.id} = ${noteReferences.noteId}
    where ${inArray(noteReferences.noteId, ids)} and ${referenceInNoteSpace(notes.groupId, notes.ownerId, itemIds)}`;
  return includeAttachments === true
    ? sql`${noteRows}
    union all
    ${attachmentRows}
    union all
    ${referenceRows}`
    : sql`${noteRows}
    union all
    ${referenceRows}`;
}

/**
 * `ref_items` and `ref_seg_hits` for the matches statements on a site with the extractor: the distinct same-space files
 * referenced by the page's notes, and each one's parts with every keyword's position, so a file referenced by many
 * notes on the page is read once. `positions` names the position columns (`p`, or `p0`…`pN`).
 */
function refTextCtes(ids: string[], terms: readonly string[], positions: readonly SQL[], itemIds: readonly string[] | undefined): SQL {
  const prefilter = terms.every(usesTrigramPath) ? sql` and (${sql.join(terms.map(t => bodyMatchesTerm(t, sql`s."text"`)), sql` or `)})` : sql``;
  // A lateral subquery fenced with offset 0 is read through an item_id index once per item; as an IN over ref_items
  // the planner may pick a seq scan and hash semi join that also reads files nobody referenced.
  // A note shows at most SEARCH_MATCHES_PER_NOTE parts and orders one file's parts by keyword count, then ord, so cutting
  // each file to its first SEARCH_MATCHES_PER_NOTE parts before the join cannot change the result; this order must stay ranked's.
  return sql`"ref_items" as materialized (select distinct ${spaceItems.id} as item_id from ${noteReferences}
      inner join ${spaceItems} on ${spaceItems.id} = ${noteReferences.targetItemId}
      inner join ${notes} on ${notes.id} = ${noteReferences.noteId}
      where ${inArray(noteReferences.noteId, ids)} and ${fileInNoteSpace(notes.groupId, notes.ownerId, itemIds)}
  ), "ref_seg_hits" as materialized (
    select * from (select d."item_id", x."ord", x."kind", x."number", x."label", x."source", ${sql.join(positions.map(c => sql`x.${c}`), sql`, `)},
           row_number() over (partition by d."item_id" order by ${positions.length > 1 ? sql`${sql.join(positions.map(c => sql`(case when x.${c} > 0 then 1 else 0 end)`), sql` + `)} desc, ` : sql``}x."ord") as frn
    from "ref_items" d cross join lateral (select s."ord", s."kind", s."number", s."label", s."source", ${sql.join(
      terms.map((t, i) => sql`position(lower(${t}) in lower(s."text")) as ${positions[i]!}`),
      sql`, `,
    )}
      from ${spaceItemSegments} s where s."item_id" = d."item_id" and s."source" <> 'none'${prefilter} offset 0) x
    where (${sql.join(positions.map(c => sql`x.${c} > 0`), sql` or `)})) y
    where y.frn <= ${SEARCH_MATCHES_PER_NOTE}
  ), `;
}

/**
 * The referenced file text rows of `hits`, joined back to every note on the page that references the file. They bring
 * the positions computed once per file in `ref_seg_hits`, so they join `hits` beside `src` rather than going through
 * its position(). The space is checked again on each reference: `ref_items` may hold a file only through another note
 * on the page.
 */
function refTextHitRows(ids: string[], positions: readonly SQL[], itemIds: readonly string[] | undefined): SQL {
  // Must match PREFIX_BY_KIND in extraction/read-text.ts.
  const sectionId = sql`(case h."kind" when 'page' then 'p' when 'slide' then 's' when 'sheet' then 'sh' else 'sec' end) || h."number"`;
  return sql`select ${noteReferences.noteId}, ${sectionId}, h."ord", h."label", null::text,
           2, ${REFERENCE_TEXT_MATCH_SOURCE}::text, null::uuid,
           null::text, ${spaceItems.mime}, h."kind", h."number", h."source",
           ${spaceItems.id}, ${spaceItems.fileName}, null::bigint, ${sql.join(positions.map(c => sql`h.${c}`), sql`, `)}
    from "ref_seg_hits" h
    inner join ${noteReferences} on ${noteReferences.targetItemId} = h."item_id"
    inner join ${spaceItems} on ${spaceItems.id} = h."item_id"
    inner join ${notes} on ${notes.id} = ${noteReferences.noteId}
    where ${inArray(noteReferences.noteId, ids)} and ${fileInNoteSpace(notes.groupId, notes.ownerId, itemIds)}`;
}

// Ranking carries positions and ids only and reads the text back for the kept rows, because a sort that carries the
// text spills the text of every matching part to disk.
const RANKED_COLUMNS = sql.raw("note_id, section_id, ord, heading, src_rank, source_kind, source_id, att_name, att_mime, att_kind, att_number, att_source, ref_item_id, ref_name, row_id");
const keptText = sql`case r.source_kind when 'reference_text' then (select s."text" from ${spaceItemSegments} s where s."item_id" = r.ref_item_id and s."ord" = r.ord)
      when 'reference' then r.ref_name else (select n."body" from ${noteSearchSections} n where n."id" = r.row_id) end`;

export function buildSearchMatchesQuery(opts: { query: string; ids: string[]; includeAttachments?: boolean; itemIds?: readonly string[] }): SQL {
  const q = opts.query;
  const configured = opts.includeAttachments === true;
  const positions = [sql.raw("p")];
  return sql`with ${configured ? refTextCtes(opts.ids, [q], positions, opts.itemIds) : sql``}src as (
    ${matchSources(opts.ids, opts.includeAttachments, opts.itemIds)}
  ), hits as (
    select *, position(lower(${q}) in lower(body)) as p from src${configured ? sql`
    union all
    ${refTextHitRows(opts.ids, positions, opts.itemIds)}` : sql``}
  ), ranked as (
    select ${configured ? sql`${RANKED_COLUMNS}, p` : sql`*`}, row_number() over (partition by note_id order by src_rank, source_id, ref_item_id, ord) as rn from hits where p > 0
  )
  ${configured ? sql`select ${MATCH_COLUMNS},
         greatest(p - ${SNIPPET_LEAD_CP}, 1) as win_start,
         substr(b.fb, greatest(p - ${SNIPPET_LEAD_CP}, 1), ${SNIPPET_LEAD_CP} + char_length(${q}) + ${SNIPPET_TAIL_CP}) as win,
         char_length(b.fb) as body_len
  from (select * from ranked where rn <= ${SEARCH_MATCHES_PER_NOTE}) r cross join lateral (select ${keptText} as fb) b
  order by note_id, rn` : sql`select ${MATCH_COLUMNS},
         greatest(p - ${SNIPPET_LEAD_CP}, 1) as win_start,
         substr(body, greatest(p - ${SNIPPET_LEAD_CP}, 1), ${SNIPPET_LEAD_CP} + char_length(${q}) + ${SNIPPET_TAIL_CP}) as win,
         char_length(body) as body_len
  from ranked where rn <= ${SEARCH_MATCHES_PER_NOTE}
  order by note_id, rn`}`;
}

/**
 * Multi-keyword rank: `(keywords missing) * 5 + tier`, so in `any` mode notes with more keywords come first and `all` mode
 * (nothing missing) only uses 0–4. Tier: title equals the keywords joined by one space 0, title starts with them 1, title
 * contains every keyword the note matched 2, title contains some of them 3, body only 4.
 */

/** The highest rank a query can produce: 3 for one keyword (the pre-#399 scale), else per the multi-keyword formula. */
export function maxSearchRank(termCount: number, mode: SearchTermsMode): number {
  if (termCount <= 1) return 3;
  return (mode === "any" ? (termCount - 1) * 5 : 0) + 4;
}

export interface MultiTermSearchQueryOpts extends Omit<NoteSearchQueryOpts, "query"> {
  /** Two to `SEARCH_TERMS_MAX` keywords from `parseSearchTerms`. */
  terms: readonly string[];
  mode: SearchTermsMode;
}

function bodyMatchesTerm(t: string, body: SQL): SQL {
  return usesTrigramPath(t)
    ? sql`lower(${body}) like lower(${"%" + escapeLike(t) + "%"})`
    : sql`position(lower(${t}) in lower(${body})) > 0`;
}

const countTrue = (conds: SQL[]): SQL => sql`(${sql.join(conds.map(c => sql`(case when ${c} then 1 else 0 end)`), sql` + `)})`;

/**
 * Multi-keyword note search (#399). Visibility (owned ∪ shared ∪ grouped) and any tag filter run once in the `visible`
 * CTE, which PostgreSQL materializes because `body_hits` and the outer query both reference it, so it is not recomputed
 * per union branch or expression. The single-scan form tests section rows directly and can use `nss_body_trgm_idx`.
 */
export function buildMultiTermNoteSearchQuery(db: DbOrTx, opts: MultiTermSearchQueryOpts) {
  const terms = opts.terms;
  if (terms.length < 2 || terms.length > SEARCH_TERMS_MAX) throw new Error("search: multi-term query needs 2 to SEARCH_TERMS_MAX terms");
  const visible = visibleNotesCte(db, opts);
  const visibleSpace = referenceInNoteSpace(sql`${visible}.${sql.identifier("group_id")}`, visible.ownerId, opts.itemIds);

  const singleScanBodyHits = () => {
    const srcBody = sql.raw(`"src"."body"`);
    const srcNoteId = sql.raw(`"src"."note_id"`);
    const bodyMatches = terms.map(t => bodyMatchesTerm(t, srcBody));
    const bodyAggSelection: Record<string, SQL.Aliased> = {
      noteId: sql<string>`${srcNoteId}`.as("note_id"),
    };
    for (let i = 0; i < terms.length; i += 1) {
      bodyAggSelection[`bh${i}`] = sql<boolean>`bool_or(${bodyMatches[i]!})`.as(`bh${i}`);
    }
    // The keyword test sits above the union all; PostgreSQL pushes it into both branches, so the sections branch can
    // still use nss_body_trgm_idx.
    const src = sql`(select ${noteSearchSections.noteId} as note_id, ${noteSearchSections.body} as body from ${noteSearchSections}
      where ${noteSearchSections.noteId} in (select ${visible.id} from ${visible})${andNoteRowsOnly(opts.includeAttachments)}
    union all
    select ${noteReferences.noteId}, ${spaceItems.fileName} from ${noteReferences}
      inner join ${spaceItems} on ${spaceItems.id} = ${noteReferences.targetItemId}
      inner join ${visible} on ${visible.id} = ${noteReferences.noteId}
      where ${visibleSpace}) as "src"`;
    return db.$with("body_hits").as(
      db
        .select(bodyAggSelection)
        .from(src)
        .where(sql`(${sql.join(bodyMatches, sql` or `)})`)
        .groupBy(srcNoteId),
    );
  };

  const perKeywordBodyHits = () => {
    const refItems = referencedFilesCte(db, visible, opts.itemIds);
    const refItemId = sql`${refItems}.${sql.identifier("item_id")}`;
    const itemCol = (i: number) => sql`"x".${sql.identifier(`bh${i}`)}`;
    const perItem = sql`(select ${refItemId} as "item_id", ${sql.join(
      terms.map((t, i) => sql`${usesTrigramPath(t) ? fileTextInAny(t, refItems, refItemId) : sql`exists (select 1 from ${spaceItemSegments} s where s."item_id" = ${refItemId} and s."source" <> 'none' and ${bodyMatchesTerm(t, sql`s."text"`)}${segmentFence(t)})`} as ${sql.identifier(`bh${i}`)}`),
      sql`, `,
    )} from ${refItems} offset 0) as "x"`;
    const itemSelection: Record<string, SQL.Aliased> = { itemId: sql<string>`"x"."item_id"`.as("item_id") };
    for (let i = 0; i < terms.length; i += 1) itemSelection[`bh${i}`] = sql<boolean>`${itemCol(i)}`.as(`bh${i}`);
    const refTextHits = db.$with("ref_text_hits").as(
      db
        .select(itemSelection)
        .from(perItem)
        .where(sql`(${sql.join(terms.map((_, i) => itemCol(i)), sql` or `)})`),
    );
    const visibleFileSpace = fileInNoteSpace(visibleGroupIdOf(visible), visible.ownerId, opts.itemIds);
    // The space is checked again, as in the one-keyword statement: ref_text_hits may hold a file only through another note.
    const termHit = (t: string, i: number): SQL =>
      sql`(exists (select 1 from ${noteSearchSections} where ${noteSearchSections.noteId} = ${visible.id}${andNoteRowsOnly(opts.includeAttachments)} and ${bodyMatchesTerm(t, sql`${noteSearchSections.body}`)})
      or exists (select 1 from ${noteReferences} inner join ${spaceItems} on ${spaceItems.id} = ${noteReferences.targetItemId}
        where ${noteReferences.noteId} = ${visible.id} and ${visibleSpace} and ${bodyMatchesTerm(t, sql`${spaceItems.fileName}`)})
      or exists (select 1 from ${noteReferences} inner join ${spaceItems} on ${spaceItems.id} = ${noteReferences.targetItemId}
        where ${noteReferences.noteId} = ${visible.id} and ${visibleFileSpace} and ${spaceItems.id} in (select ${sql.identifier("item_id")} from ${refTextHits} where ${refTextHits}.${sql.identifier(`bh${i}`)})))`;
    const termCol = (i: number) => sql`"terms".${sql.identifier(`bh${i}`)}`;
    // offset 0 keeps the subquery from being pulled up, which would evaluate every EXISTS a second time in the WHERE.
    const perTerm = sql`(select ${visible.id} as note_id, ${sql.join(terms.map((t, i) => sql`${termHit(t, i)} as ${sql.identifier(`bh${i}`)}`), sql`, `)}
      from ${visible} offset 0) as "terms"`;
    const selection: Record<string, SQL.Aliased> = { noteId: sql<string>`"terms"."note_id"`.as("note_id") };
    for (let i = 0; i < terms.length; i += 1) selection[`bh${i}`] = sql<boolean>`${termCol(i)}`.as(`bh${i}`);
    const bodyHits = db.$with("body_hits").as(
      db
        .select(selection)
        .from(perTerm)
        .where(sql`(${sql.join(terms.map((_, i) => termCol(i)), sql` or `)})`),
    );
    return { refItems, refTextHits, bodyHits };
  };

  // With attachment rows a single scan evaluates lower(body) for every keyword on every visible row, so each
  // keyword gets an EXISTS that stops at a note's first hit; without them the single scan with its trigram prefilter
  // is cheaper, notably when a keyword is absent.
  const perKeyword = opts.includeAttachments === true ? perKeywordBodyHits() : null;
  const bodyHitsCte = perKeyword?.bodyHits ?? singleScanBodyHits();

  const titleHits = terms.map(t => sql`position(lower(${t}) in lower(${visible.title})) > 0`);
  const bodyHits = terms.map((_, i) => sql`coalesce("body_hits".${sql.identifier(`bh${i}`)}, false)`);
  const termHits = terms.map((_, i) => sql`(${titleHits[i]!} or ${bodyHits[i]!})`);
  const anyTitle = sql`(${sql.join(titleHits, sql` or `)})`;
  // Every row in `body_hits` satisfied `(m0 or m1 or ...)`, so a non-null join key is equivalent to `bh0 or ... or bhN`.
  const anyBody = sql`("body_hits"."note_id" is not null)`;
  const matched = opts.mode === "any" ? sql`(${sql.join(termHits, sql` or `)})` : sql`(${sql.join(termHits, sql` and `)})`;
  const phrase = terms.join(" ");
  const matchedCount = countTrue(termHits);
  const titleCount = countTrue(titleHits);
  const rankExpr = sql<number>`((${terms.length} - ${matchedCount}) * 5 + case
    when lower(${visible.title}) = lower(${phrase}) then 0
    when position(lower(${phrase}) in lower(${visible.title})) = 1 then 1
    when ${titleCount} = ${matchedCount} then 2
    when ${titleCount} > 0 then 3
    else 4 end)`;
  const rank = sql<number>`${rankExpr}`.as("rank");
  const titleHitCol = sql<boolean>`${anyTitle}`.as("title_hit");
  const bodyHitCol = sql<boolean>`${anyBody}`.as("body_hit");
  const termHitsCol = sql<boolean[]>`array[${sql.join(termHits, sql`, `)}]`.as("term_hits");
  const page = opts.page;
  const after = page?.after ?? null;
  const keysetCond =
    after === null
      ? undefined
      : or(
          sql`${rankExpr} > ${after.rank}`,
          and(sql`${rankExpr} = ${after.rank}`, sql`(${visible.updatedAt}, ${visible.id}) < (${after.updatedAtKey}::timestamptz, ${after.id}::uuid)`),
        );
  const updatedAtKey = sql<string>`to_char(${visible.updatedAt} at time zone 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`.as("updated_at_key");

  return db
    .with(...(perKeyword === null ? [visible, bodyHitsCte] : [visible, perKeyword.refItems, perKeyword.refTextHits, bodyHitsCte]))
    .select({
      id: visible.id,
      title: visible.title,
      ownerId: visible.ownerId,
      slug: visible.slug,
      slugIsCustom: visible.slugIsCustom,
      prevSlug: visible.prevSlug,
      ownerHandle: visible.ownerHandle,
      createdAt: visible.createdAt,
      updatedAt: visible.updatedAt,
      lastEditedAt: visible.lastEditedAt,
      lastEditedAgentLabel: visible.lastEditedAgentLabel,
      editorHandle: visible.editorHandle,
      groupId: visible.groupId,
      groupName: visible.groupName,
      groupCanDelete: visible.groupCanDelete,
      groupCanManagePublicLink: visible.groupCanManagePublicLink,
      viewerFolderId: visible.viewerFolderId,
      rank,
      titleHit: titleHitCol,
      bodyHit: bodyHitCol,
      termHits: termHitsCol,
      ...(page !== undefined ? { updatedAtKey } : {}),
      role: visible.role,
    })
    .from(visible)
    .leftJoin(bodyHitsCte, eq(sql`"body_hits"."note_id"`, visible.id))
    .where(and(opts.bodyOnly === true ? and(matched, anyBody) : matched, keysetCond))
    .orderBy(asc(sql.raw('"rank"')), desc(visible.updatedAt), desc(visible.id))
    .limit(opts.limit + 1);
}

/**
 * Multi-keyword sections: a section counts when it contains any keyword. Up to `SEARCH_MATCHES_PER_NOTE` per note, the
 * ones with the most distinct keywords first, then in the one-keyword order. `p` is the earliest hit of any keyword (the snippet is
 * centred on it), `ps` every keyword's position. The window is sized for the longest keyword.
 */
export function buildMultiTermSearchMatchesQuery(opts: { terms: readonly string[]; ids: string[]; includeAttachments?: boolean; itemIds?: readonly string[] }): SQL {
  const positions = opts.terms.map(t => sql`position(lower(${t}) in lower(body))`);
  const cols = opts.terms.map((_, i) => sql.raw(`p${i}`));
  const maxLen = Math.max(...opts.terms.map(t => Array.from(t).length));
  const configured = opts.includeAttachments === true;
  return sql`with ${configured ? refTextCtes(opts.ids, opts.terms, cols, opts.itemIds) : sql``}src as (
    ${matchSources(opts.ids, opts.includeAttachments, opts.itemIds)}
  ), hits as (
    select *, ${sql.join(positions.map((p, i) => sql`${p} as ${cols[i]!}`), sql`, `)}
    from src${configured ? sql`
    union all
    ${refTextHitRows(opts.ids, cols, opts.itemIds)}` : sql``}
  ), scored as (
    select *, ${sql.join(cols.map(c => sql`(case when ${c} > 0 then 1 else 0 end)`), sql` + `)} as k,
           least(${sql.join(cols.map(c => sql`nullif(${c}, 0)`), sql`, `)}) as p
    from hits
  ), ranked as (
    select ${configured ? sql`${RANKED_COLUMNS}, p, k, ${sql.join(cols, sql`, `)}` : sql`*`}, row_number() over (partition by note_id order by k desc, src_rank, source_id, ref_item_id, ord) as rn from scored where k > 0
  )
  ${configured ? sql`select ${MATCH_COLUMNS}, array[${sql.join(cols, sql`, `)}] as ps,
         greatest(p - ${SNIPPET_LEAD_CP}, 1) as win_start,
         substr(b.fb, greatest(p - ${SNIPPET_LEAD_CP}, 1), ${SNIPPET_LEAD_CP + maxLen + SNIPPET_TAIL_CP}) as win,
         char_length(b.fb) as body_len
  from (select * from ranked where rn <= ${SEARCH_MATCHES_PER_NOTE}) r cross join lateral (select ${keptText} as fb) b
  order by note_id, rn` : sql`select ${MATCH_COLUMNS}, array[${sql.join(cols, sql`, `)}] as ps,
         greatest(p - ${SNIPPET_LEAD_CP}, 1) as win_start,
         substr(body, greatest(p - ${SNIPPET_LEAD_CP}, 1), ${SNIPPET_LEAD_CP + maxLen + SNIPPET_TAIL_CP}) as win,
         char_length(body) as body_len
  from ranked where rn <= ${SEARCH_MATCHES_PER_NOTE}
  order by note_id, rn`}`;
}
