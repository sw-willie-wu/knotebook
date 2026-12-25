/**
 * #108: guard that `mcp/queries.ts` builds a fresh set of branch selects on every call.
 *
 * **Why**: drizzle's select builder is **mutable and single-use**. Reusing the same `owned`/`shared` for a second `unionAll(...)` gives a malformed
 * query with an extra `union all` segment and **throws no exception**; the contamination is also **retroactive**: after the second is built, `toSQL()`
 * on the first query object turns malformed too.
 *
 * This guards that **our assembly functions build fresh every time**, not drizzle's behaviour; if drizzle fixes it, this family stays green, which is what we want.
 *
 * No connection, only `.toSQL()`: `pg.Pool` points at an unreachable address (port 1) and never connects.
 */
import { afterAll, describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import pg from "pg";
import { createDb } from "../../src/db/index.js";
import { buildNoteListQuery } from "../../src/mcp/queries.js";
import { PgDialect } from "drizzle-orm/pg-core";
import {
  buildMultiTermNoteSearchQuery, buildMultiTermSearchMatchesQuery, buildNoteSearchQuery as buildFullTextQuery, buildSearchMatchesQuery, SEARCH_MATCHES_PER_NOTE,
} from "../../src/notes/search-sql.js";
import {
  GOLDEN_MATCH_IDS, GOLDEN_MATCHES_PARAMS, GOLDEN_MATCHES_SQL, GOLDEN_MULTI_MATCHES_PARAMS, GOLDEN_MULTI_MATCHES_SQL,
  GOLDEN_MULTI_PARAMS, GOLDEN_MULTI_PARAMS_ATTACHMENTS, GOLDEN_MULTI_SQL, GOLDEN_MULTI_SQL_ATTACHMENTS, GOLDEN_MULTI_TERMS, GOLDEN_PARAMS,
  GOLDEN_PARAMS_ATTACHMENTS, GOLDEN_SQL, GOLDEN_SQL_ATTACHMENTS, GOLDEN_USER,
} from "./search-sql-golden.js";

const pool = new pg.Pool({ connectionString: "postgres://u:p@127.0.0.1:1/none" });
const db = createDb(pool);

afterAll(async () => {
  await pool.end();
});

const USER = randomUUID();
const CURSOR = { updatedAt: new Date("2026-09-07T00:00:00.000Z"), id: randomUUID() };

const countUnionAll = (sql: string): number => sql.split("union all").length - 1;

describe("#108 buildNoteListQuery", () => {
  it("calling twice: both SQL texts contain exactly two union all (three branches)", () => {
    const first = buildNoteListQuery(db, { userId: USER, cursor: CURSOR, limit: 50 });
    const second = buildNoteListQuery(db, { userId: USER, cursor: CURSOR, limit: 50 });
    expect(countUnionAll(first.toSQL().sql)).toBe(2);
    expect(countUnionAll(second.toSQL().sql)).toBe(2);
  });

  it("after building the second, `toSQL()` on the first object still contains exactly two union all (three branches) (retroactive contamination)", () => {
    const first = buildNoteListQuery(db, { userId: USER, cursor: CURSOR, limit: 50 });
    buildNoteListQuery(db, { userId: USER, cursor: CURSOR, limit: 50 });
    expect(countUnionAll(first.toSQL().sql)).toBe(2);
  });

  // This also guards the silent-row-loss precision gap: the cursor only has milliseconds (JS `Date.toISOString()`), so the sort key and the left
  // side of the keyset predicate must first be `date_trunc('milliseconds', ...)`. Left at microseconds, rows in the same millisecond with a smaller
  // microsecond are cut off in bulk, with no error and no duplicate: they just vanish (an end-to-end case is on the integration side).
  it("SQL has a millisecond-precision keyset predicate and a deterministic order on the union", () => {
    const sql = buildNoteListQuery(db, { userId: USER, cursor: CURSOR, limit: 50 }).toSQL().sql;
    // The keyset appears once in the where of each of the three selects, with the millisecond-truncated expression on the left.
    expect(sql.split(`(date_trunc('milliseconds', "notes"."updated_at"), "notes"."id") <`).length - 1).toBe(3);
    // Catches "the keyset's left side uses the raw column": that would be a different precision from the cursor.
    expect(sql).not.toContain(`("notes"."updated_at", "notes"."id") <`);
    // ORDER BY of a set operation accepts only output column names, so the sort key must be a named output column.
    expect(sql).toContain(`date_trunc('milliseconds', "notes"."updated_at") as "updated_at_ms"`);
    expect(sql).toContain(`order by "updated_at_ms" desc, "id" desc`);
    expect(sql).toMatch(/limit \$\d+$/);
  });

  it("without a cursor there is no keyset predicate and the other shapes are unchanged", () => {
    const sql = buildNoteListQuery(db, { userId: USER, cursor: null, limit: 50 }).toSQL().sql;
    expect(sql).not.toContain(`"notes"."id") <`);
    expect(countUnionAll(sql)).toBe(2);
    expect(sql).toContain(`order by "updated_at_ms" desc, "id" desc`);
  });
});

describe("#108 buildNoteSearchQuery", () => {
  it("calling twice: each contains exactly two union all (three branches), and the first object still has exactly two afterwards", () => {
    const first = buildFullTextQuery(db, { userId: USER, query: "hello", limit: 20 });
    const second = buildFullTextQuery(db, { userId: USER, query: "hello", limit: 20 });
    expect(countUnionAll(first.toSQL().sql)).toBe(2);
    expect(countUnionAll(second.toSQL().sql)).toBe(2);
    expect(countUnionAll(first.toSQL().sql)).toBe(2);
  });

  it("sorted by the output column name rank, and the match uses a non-pattern position() rather than like", () => {
    const { sql, params } = buildFullTextQuery(db, { userId: USER, query: "50%", limit: 20 }).toSQL();
    // `orderBy(rankExpr)` (putting the CASE expression straight into ORDER BY) is something drizzle can generate but pg rejects
    // (`invalid UNION/INTERSECT/EXCEPT ORDER BY clause`): the ORDER BY of a set operation accepts only output column names.
    expect(sql).toContain(`order by "rank" asc, "updated_at" desc, "id" desc`);
    expect(sql).not.toMatch(/order by[\s\S]*case when/);
    // Non-pattern matching: `%` isn't treated as a wildcard, so no ESCAPE is needed, and like/ilike must not appear.
    expect(sql.toLowerCase()).not.toContain(" like ");
    expect(sql.toLowerCase()).not.toContain(" ilike ");
    expect(sql).toContain("position(");
    // Third check: the query string is sent as a parameter, not in the SQL text.
    expect(sql).not.toContain("50%");
    expect(params).toContain("50%");
  });
});

describe("#93 notes/search-sql", () => {
  it("list statement: each of the three branches has an EXISTS subquery matching note_search_sections; rank is the fourth level; title_hit/body_hit; ordered by output columns; non-pattern", () => {
    const { sql, params } = buildFullTextQuery(db, { userId: USER, query: "50%", limit: 20 }).toSQL();
    expect(countUnionAll(sql)).toBe(2);
    expect(sql.split("note_search_sections").length - 1).toBeGreaterThanOrEqual(3);
    expect(sql.toLowerCase()).toContain("exists (");
    expect(sql).toContain("else 3 end");
    expect(sql).toContain(`"title_hit"`);
    expect(sql).toContain(`"body_hit"`);
    expect(sql).toContain(`order by "rank" asc, "updated_at" desc, "id" desc`);
    expect(sql.toLowerCase()).not.toContain(" like ");
    expect(sql).not.toContain("50%");
    expect(params).toContain("50%");
  });
  // #93: the bodyOnly/page options
  it("without the new options, toSQL() is byte-identical to the golden (the MCP SQL is unchanged)", () => {
    const { sql, params } = buildFullTextQuery(db, { userId: GOLDEN_USER, query: "q", limit: 20 }).toSQL();
    expect(sql).toBe(GOLDEN_SQL);
    expect(params).toEqual(GOLDEN_PARAMS);
  });
  it("#664 includeAttachments: true is byte-identical to its golden, for one and for several keywords", () => {
    const one = buildFullTextQuery(db, { userId: GOLDEN_USER, query: "q", limit: 20, includeAttachments: true }).toSQL();
    expect(one.sql).toBe(GOLDEN_SQL_ATTACHMENTS);
    expect(one.params).toEqual(GOLDEN_PARAMS_ATTACHMENTS);
    const multi = buildMultiTermNoteSearchQuery(db, { userId: GOLDEN_USER, terms: GOLDEN_MULTI_TERMS, mode: "all", limit: 20, includeAttachments: true }).toSQL();
    expect(multi.sql).toBe(GOLDEN_MULTI_SQL_ATTACHMENTS);
    expect(multi.params).toEqual(GOLDEN_MULTI_PARAMS_ATTACHMENTS);
  });
  it("#664 several keywords without includeAttachments are byte-identical to their golden", () => {
    const { sql, params } = buildMultiTermNoteSearchQuery(db, { userId: GOLDEN_USER, terms: GOLDEN_MULTI_TERMS, mode: "all", limit: 20 }).toSQL();
    expect(sql).toBe(GOLDEN_MULTI_SQL);
    expect(params).toEqual(GOLDEN_MULTI_PARAMS);
  });
  it("#712 the matches statements without includeAttachments are byte-identical to their golden", () => {
    const dialect = new PgDialect();
    const one = dialect.sqlToQuery(buildSearchMatchesQuery({ query: "q", ids: GOLDEN_MATCH_IDS }));
    expect(one.sql).toBe(GOLDEN_MATCHES_SQL);
    expect(one.params).toEqual(GOLDEN_MATCHES_PARAMS);
    const multi = dialect.sqlToQuery(buildMultiTermSearchMatchesQuery({ terms: GOLDEN_MULTI_TERMS, ids: GOLDEN_MATCH_IDS }));
    expect(multi.sql).toBe(GOLDEN_MULTI_MATCHES_SQL);
    expect(multi.params).toEqual(GOLDEN_MULTI_MATCHES_PARAMS);
  });
  it("#712 the configured one-keyword statement lists visible notes once and reads referenced file text through ref_text_hits", () => {
    const { sql } = buildFullTextQuery(db, { userId: USER, query: "q", limit: 20, includeAttachments: true }).toSQL();
    expect(sql.startsWith(`with "visible" as (`)).toBe(true);
    expect(countUnionAll(sql)).toBe(2);
    expect(sql.match(/from "space_item_segments"/g)).toHaveLength(1);
    // The EXISTS must sit above a DISTINCT: a qual with a subplan is never pushed into it, so each file is tested once whatever the plan.
    expect(sql).toContain(`"ref_items" as (select distinct "space_items"."id" as "item_id" from "visible"`);
    expect(sql.match(/"ref_text_hits"/g)!.length).toBeGreaterThanOrEqual(3); // definition + WHERE + body_hit column
    expect(sql).toContain("offset 0");
    expect(buildFullTextQuery(db, { userId: USER, query: "qqq", limit: 20, includeAttachments: true }).toSQL().sql).not.toContain("offset 0");
  });
  it("#712 configured several keywords: one ref_text_hits with a column per keyword; the not-configured statement has no segments", () => {
    const on = buildMultiTermNoteSearchQuery(db, { userId: USER, terms: ["q", "r"], mode: "all", limit: 20, includeAttachments: true }).toSQL().sql;
    expect(on).toContain(`"ref_text_hits" as (`);
    expect(on.match(/from "space_item_segments"/g)).toHaveLength(2);
    // Each file is tested once: the keyword columns are computed over the DISTINCT items, fenced so the WHERE can't repeat them.
    expect(on).toContain(`"ref_items" as (select distinct "space_items"."id" as "item_id" from "visible"`);
    expect(on).toContain(`from "ref_items" offset 0) as "x"`);
    // The space rule without the file name: once in ref_items and again for each keyword at note level.
    expect(on.split(`"space_items"."kind" = 'file' and (("visible"."group_id" is not null`).length - 1).toBe(3);
    const off = buildMultiTermNoteSearchQuery(db, { userId: USER, terms: ["q", "r"], mode: "all", limit: 20 }).toSQL().sql;
    expect(off).not.toContain("space_item_segments");
    const mixed = buildMultiTermNoteSearchQuery(db, { userId: USER, terms: ["q", "qqq"], mode: "all", limit: 20, includeAttachments: true }).toSQL().sql;
    const trigramOnly = buildMultiTermNoteSearchQuery(db, { userId: USER, terms: ["qqq", "rrr"], mode: "all", limit: 20, includeAttachments: true }).toSQL().sql;
    expect(mixed.split("offset 0").length - trigramOnly.split("offset 0").length).toBe(1);
    // A keyword with trigrams tests the reader's files through one uncorrelated IN restricted to ref_items; one without keeps the fenced EXISTS.
    const readerIn = /"ref_items"\."item_id" in \(select s\."item_id" from "space_item_segments" s where s\."item_id" = any\(array\(select "item_id" from "ref_items"\)\) and s\."source" <> 'none' and lower\(s\."text"\) like lower\(\$\d+\)\)/g;
    expect(trigramOnly.match(readerIn)).toHaveLength(2);
    expect(trigramOnly).not.toContain(`exists (select 1 from "space_item_segments"`);
    expect(mixed.match(readerIn)).toHaveLength(1);
    expect(mixed.match(/exists \(select 1 from "space_item_segments" s where s\."item_id" = "ref_items"\."item_id" and s\."source" <> 'none' and position\(/g)).toHaveLength(1);
    // The one-keyword statement keeps its correlated EXISTS.
    const single = buildFullTextQuery(db, { userId: USER, query: "qqq", limit: 20, includeAttachments: true }).toSQL().sql;
    expect(single).not.toContain("any(array(");
    expect(single).toContain(`where exists (select 1 from "space_item_segments" s where s."item_id" = "ref_items"."item_id" and s."source" <> 'none' and lower(s."text") like lower($`);
  });
  it("#712 every configured statement skips parts with source none", () => {
    const dialect = new PgDialect();
    // [statement, reads of a kept row's text]: that read takes back by key a part ref_seg_hits has already filtered.
    const texts: Array<[string, number]> = [
      [buildFullTextQuery(db, { userId: USER, query: "q", limit: 20, includeAttachments: true }).toSQL().sql, 0],
      [buildFullTextQuery(db, { userId: USER, query: "qqq", limit: 20, includeAttachments: true }).toSQL().sql, 0],
      [buildMultiTermNoteSearchQuery(db, { userId: USER, terms: ["q", "r"], mode: "all", limit: 20, includeAttachments: true }).toSQL().sql, 0],
      [buildMultiTermNoteSearchQuery(db, { userId: USER, terms: ["qqq", "rrr"], mode: "all", limit: 20, includeAttachments: true }).toSQL().sql, 0],
      [dialect.sqlToQuery(buildSearchMatchesQuery({ query: "q", ids: GOLDEN_MATCH_IDS, includeAttachments: true })).sql, 1],
      [dialect.sqlToQuery(buildMultiTermSearchMatchesQuery({ terms: ["q", "r"], ids: GOLDEN_MATCH_IDS, includeAttachments: true })).sql, 1],
    ];
    for (const [t, kept] of texts) {
      const scans = t.split(`from "space_item_segments" s where s."item_id" = `).length - 1;
      expect(scans).toBeGreaterThanOrEqual(1);
      expect(t.split(`from "space_item_segments" s where s."item_id" = r.ref_item_id and s."ord" = r.ord)`).length - 1).toBe(kept);
      expect(t.split(`s."source" <> 'none'`).length - 1).toBe(scans - kept);
    }
  });
  it("#712 configured matches read segments once per file in a materialized CTE; file names rank after file text", () => {
    const dialect = new PgDialect();
    const one = dialect.sqlToQuery(buildSearchMatchesQuery({ query: "q", ids: GOLDEN_MATCH_IDS, includeAttachments: true })).sql;
    const multi = dialect.sqlToQuery(buildMultiTermSearchMatchesQuery({ terms: ["q", "r"], ids: GOLDEN_MATCH_IDS, includeAttachments: true })).sql;
    for (const t of [one, multi]) {
      expect(t).toContain(`"ref_items" as materialized (select distinct "space_items"."id" as item_id from "note_references"`);
      expect(t).toContain(`"ref_seg_hits" as materialized (`);
      // One read of every referenced file's parts, and one keyed read of each kept row's text after the per-note cut.
      expect(t.match(/from "space_item_segments"/g)).toHaveLength(2);
      expect(t).toContain(`from (select * from ranked where rn <= $`);
      expect(t).toMatch(/\) r cross join lateral \(select case r\.source_kind when 'reference_text' then \(select s\."text" from "space_item_segments" s where s\."item_id" = r\.ref_item_id and s\."ord" = r\.ord\)\s+when 'reference' then r\.ref_name else \(select n\."body" from "note_search_sections" n where n\."id" = r\.row_id\) end as fb\) b/);
      // Neither the parts nor the ranking carry text: ranked lists its columns, and the file-text rows bring no body.
      expect(t).not.toContain(`x."text"`);
      expect(t).toMatch(/ranked as \(\s+select note_id, section_id, ord, heading, src_rank, source_kind, source_id, att_name, att_mime, att_kind, att_number, att_source, ref_item_id, ref_name, row_id, p,/);
      expect(t).toMatch(/from "ref_seg_hits" h/);
      expect(t).toContain(`h."label", null::text,`);
      // Each file keeps its first SEARCH_MATCHES_PER_NOTE parts in the note's order before the join.
      expect(t).toMatch(/\) y\s+where y\.frn <= \$\d+/);
      // One lateral subquery per distinct item, fenced so it can't be flattened into a join over every file's parts.
      expect(t).toContain(`from "ref_items" d cross join lateral (select `);
      expect(t).toContain(`from "space_item_segments" s where s."item_id" = d."item_id" and s."source" <> 'none'`);
      expect(t).toMatch(/offset 0\) x\s+where /);
      expect(t).toMatch(/\$\d+::text, 0, ''::text, "space_items"\."file_name",\s+3,/);
      expect(t).toMatch(/from "ref_seg_hits" h\s+inner join "note_references" on "note_references"\."target_item_id" = h\."item_id"/);
    }
    expect(one).toContain(`row_number() over (partition by d."item_id" order by x."ord") as frn`);
    expect(multi).toContain(`row_number() over (partition by d."item_id" order by (case when x.p0 > 0 then 1 else 0 end) + (case when x.p1 > 0 then 1 else 0 end) desc, x."ord") as frn`);
    for (const q of [
      dialect.sqlToQuery(buildSearchMatchesQuery({ query: "q", ids: GOLDEN_MATCH_IDS, includeAttachments: true })),
      dialect.sqlToQuery(buildMultiTermSearchMatchesQuery({ terms: ["q", "r"], ids: GOLDEN_MATCH_IDS, includeAttachments: true })),
    ]) {
      const cut = /where y\.frn <= \$(\d+)/.exec(q.sql)!;
      expect(q.params[Number(cut[1]) - 1]).toBe(SEARCH_MATCHES_PER_NOTE);
    }
    for (const terms of [["q"], ["q", "r"]]) {
      const off = terms.length === 1
        ? dialect.sqlToQuery(buildSearchMatchesQuery({ query: "q", ids: GOLDEN_MATCH_IDS })).sql
        : dialect.sqlToQuery(buildMultiTermSearchMatchesQuery({ terms, ids: GOLDEN_MATCH_IDS })).sql;
      expect(off).not.toContain("space_item_segments");
      expect(off).not.toContain("ref_items");
      expect(off).toMatch(/\$\d+::text, 0, ''::text, "space_items"\."file_name",\s+2,/);
    }
  });
  it("#664 includeAttachments omitted and false are byte-identical, in all four builders", () => {
    const ids = [randomUUID()];
    const dialect = new PgDialect();
    expect(buildFullTextQuery(db, { userId: USER, query: "q", limit: 20, includeAttachments: false }).toSQL())
      .toEqual(buildFullTextQuery(db, { userId: USER, query: "q", limit: 20 }).toSQL());
    expect(buildMultiTermNoteSearchQuery(db, { userId: USER, terms: ["q", "r"], mode: "any", limit: 20, includeAttachments: false }).toSQL())
      .toEqual(buildMultiTermNoteSearchQuery(db, { userId: USER, terms: ["q", "r"], mode: "any", limit: 20 }).toSQL());
    expect(dialect.sqlToQuery(buildSearchMatchesQuery({ query: "q", ids, includeAttachments: false })))
      .toEqual(dialect.sqlToQuery(buildSearchMatchesQuery({ query: "q", ids })));
    expect(dialect.sqlToQuery(buildMultiTermSearchMatchesQuery({ terms: ["q", "r"], ids, includeAttachments: false })))
      .toEqual(dialect.sqlToQuery(buildMultiTermSearchMatchesQuery({ terms: ["q", "r"], ids })));
  });
  it("#664 without includeAttachments every builder keeps the note-only source condition on note_search_sections", () => {
    const ids = [randomUUID()];
    const dialect = new PgDialect();
    const texts = [
      buildFullTextQuery(db, { userId: USER, query: "q", limit: 20 }).toSQL().sql,
      buildMultiTermNoteSearchQuery(db, { userId: USER, terms: ["q", "r"], mode: "any", limit: 20 }).toSQL().sql,
      dialect.sqlToQuery(buildSearchMatchesQuery({ query: "q", ids })).sql,
      dialect.sqlToQuery(buildMultiTermSearchMatchesQuery({ terms: ["q", "r"], ids })).sql,
    ];
    for (const t of texts) {
      const scans = t.split(`from "note_search_sections"`).length - 1;
      expect(scans).toBeGreaterThanOrEqual(1);
      expect(t.split(`"note_search_sections"."source_kind" = 'note'`).length - 1).toBe(scans);
    }
  });
  it("no options, bodyOnly: false, and page: undefined are byte-identical", () => {
    const base = buildFullTextQuery(db, { userId: USER, query: "q", limit: 20 }).toSQL();
    const off = buildFullTextQuery(db, { userId: USER, query: "q", limit: 20, bodyOnly: false }).toSQL();
    const noPage = buildFullTextQuery(db, { userId: USER, query: "q", limit: 20, page: undefined }).toSQL();
    expect(off).toEqual(base);
    expect(noPage).toEqual(base);
  });
  it("bodyOnly: true gives different sql from the default, still exactly two union all", () => {
    const base = buildFullTextQuery(db, { userId: USER, query: "q", limit: 20 }).toSQL();
    const body = buildFullTextQuery(db, { userId: USER, query: "q", limit: 20, bodyOnly: true }).toSQL();
    expect(body.sql).not.toBe(base.sql);
    expect(countUnionAll(body.sql)).toBe(2);
  });
  it("page: with after null there is one more column, updated_at_key, and no keyset; with after set, the keyset values go through parameters", () => {
    const first = buildFullTextQuery(db, { userId: USER, query: "q", limit: 20, page: { after: null } }).toSQL();
    expect(first.sql).toContain(`"updated_at_key"`);
    expect(first.sql).not.toContain("::timestamptz");
    const key = { rank: 2, updatedAtKey: "2026-01-01T00:00:00.123456Z", id: randomUUID() };
    const next = buildFullTextQuery(db, { userId: USER, query: "q", limit: 20, page: { after: key } }).toSQL();
    expect(next.sql).toContain("::timestamptz");
    expect(countUnionAll(next.sql)).toBe(2);
    expect(next.params).toEqual(expect.arrayContaining([key.updatedAtKey, key.id]));
    expect(next.sql).not.toContain(key.updatedAtKey);
    expect(next.sql).not.toContain(key.id);
  });
  it("calling twice builds fresh each time (single-use builders)", () => {
    const first = buildFullTextQuery(db, { userId: USER, query: "x", limit: 5 });
    buildFullTextQuery(db, { userId: USER, query: "x", limit: 5 });
    expect(countUnionAll(first.toSQL().sql)).toBe(2);
  });
  it("matches statement: the id list is in ($1, $2), not any(...); the query string goes through parameters; 3 per note", () => {
    const a = randomUUID();
    const b = randomUUID();
    const q = new PgDialect().sqlToQuery(buildSearchMatchesQuery({ query: "zeta", ids: [a, b] }));
    expect(q.sql).toMatch(/in \(\$\d+, \$\d+\)/);
    expect(q.sql.toLowerCase()).not.toContain("any(");
    expect(q.sql).not.toContain("zeta");
    expect(q.params).toEqual(expect.arrayContaining(["zeta", a, b]));
    expect(q.sql).toMatch(/rn <= \$\d+|rn <= 3/);
  });

  it("#399 multi-term query: scans note_search_sections once via CTE, builds fresh on repeated calls, binds terms and tags as parameters", () => {
    const tag = randomUUID();
    const key = { rank: 4, updatedAtKey: "2026-01-01T00:00:00.123456Z", id: randomUUID() };
    const first = buildMultiTermNoteSearchQuery(db, {
      userId: USER,
      terms: ["alpha", "beta", "gamma", "delta"],
      mode: "any",
      limit: 20,
      bodyOnly: true,
      tagIds: [tag],
      page: { after: key },
    });
    buildMultiTermNoteSearchQuery(db, { userId: USER, terms: ["one", "two"], mode: "all", limit: 10 });
    const { sql, params } = first.toSQL();
    // Two join the three visibility branches; one joins referenced file names to the sections in body_hits (#664).
    expect(countUnionAll(sql)).toBe(3);
    expect(sql.split(`from "note_search_sections"`).length - 1).toBe(1);
    expect(sql).toContain(`"body_hits"`);
    expect(sql).toContain(`bool_or(`);
    expect(sql).not.toContain("alpha");
    expect(sql).not.toContain(tag);
    expect(params).toContain("%alpha%");
    expect(params).toContain(tag);
  });
  it("#664 multi-term query with includeAttachments: one note_search_sections test per keyword, binds terms and tags as parameters", () => {
    const tag = randomUUID();
    const key = { rank: 4, updatedAtKey: "2026-01-01T00:00:00.123456Z", id: randomUUID() };
    const { sql, params } = buildMultiTermNoteSearchQuery(db, {
      userId: USER,
      terms: ["alpha", "beta", "gamma", "delta"],
      mode: "any",
      limit: 20,
      bodyOnly: true,
      tagIds: [tag],
      page: { after: key },
      includeAttachments: true,
    }).toSQL();
    expect(countUnionAll(sql)).toBe(2);
    expect(sql.split(`from "note_search_sections"`).length - 1).toBe(4);
    expect(sql).toContain(`"body_hits"`);
    expect(sql).not.toContain(`bool_or(`);
    expect(sql).not.toContain("alpha");
    expect(sql).not.toContain(tag);
    expect(params).toContain("%alpha%");
    expect(params).toContain(tag);
  });
});
