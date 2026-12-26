import { describe, expect, it } from "vitest";
import { randomUUID } from "node:crypto";
import { Pool } from "pg";
import { freshDb } from "./helpers.js";

const seedUpload = async (pool: Pool) => {
  const alice = (await pool.query(`insert into users (email, display_name) values ($1, 'Alice') returning id`, [`alice-ae-${randomUUID()}@example.com`])).rows[0].id as string;
  const note = (await pool.query(`insert into notes (owner_id) values ($1) returning id`, [alice])).rows[0].id as string;
  const upload = (await pool.query(`insert into uploads (note_id, uploader_id, mime, size) values ($1, $2, 'application/pdf', 100) returning id`, [note, alice])).rows[0].id as string;
  return { alice, note, upload };
};

const insertSegment = (pool: Pool, upload: string, ord: number, kind: string, number: number) =>
  pool.query(
    `insert into attachment_segments (upload_id, ord, kind, number, format, source, text) values ($1, $2, $3, $4, 'text', 'text_layer', 'hello')`,
    [upload, ord, kind, number],
  );

describe("attachment_extractions", () => {
  it("a settled row needs an extractor_version", async () => {
    const { pool } = await freshDb();
    const { upload } = await seedUpload(pool);
    await expect(pool.query(`insert into attachment_extractions (upload_id, status) values ($1, 'done')`, [upload]))
      .rejects.toMatchObject({ code: "23514", constraint: "attachment_extractions_version_chk" });
    await pool.query(`insert into attachment_extractions (upload_id, status) values ($1, 'pending')`, [upload]);
    await pool.query(`update attachment_extractions set status = 'done', extractor_version = 1 where upload_id = $1`, [upload]);
  });

  it("rejects a status outside the list", async () => {
    const { pool } = await freshDb();
    const { upload } = await seedUpload(pool);
    await expect(pool.query(`insert into attachment_extractions (upload_id, status, extractor_version) values ($1, 'running', 1)`, [upload]))
      .rejects.toMatchObject({ code: "23514", constraint: "attachment_extractions_status_chk" });
  });

  it("new rows start with zero counters", async () => {
    const { pool } = await freshDb();
    const { upload } = await seedUpload(pool);
    await pool.query(`insert into attachment_extractions (upload_id, status) values ($1, 'pending')`, [upload]);
    const { rows } = await pool.query(`select chars, pages_without_text, attempts, claimed_at, updated_at is not null as has_updated from attachment_extractions`);
    expect(rows).toEqual([{ chars: 0, pages_without_text: 0, attempts: 0, claimed_at: null, has_updated: true }]);
  });

  it("deleting the upload removes the extraction row and its segments", async () => {
    const { pool } = await freshDb();
    const { upload } = await seedUpload(pool);
    await pool.query(`insert into attachment_extractions (upload_id, status, extractor_version) values ($1, 'done', 1)`, [upload]);
    await insertSegment(pool, upload, 0, "page", 1);
    await insertSegment(pool, upload, 1, "page", 2);
    await pool.query(`delete from uploads where id = $1`, [upload]);
    expect((await pool.query(`select count(*)::int as n from attachment_extractions`)).rows[0].n).toBe(0);
    expect((await pool.query(`select count(*)::int as n from attachment_segments`)).rows[0].n).toBe(0);
  });
});

describe("attachment_segments", () => {
  it("one segment per (upload, kind, number)", async () => {
    const { pool } = await freshDb();
    const { upload } = await seedUpload(pool);
    await pool.query(`insert into attachment_extractions (upload_id, status, extractor_version) values ($1, 'done', 1)`, [upload]);
    await insertSegment(pool, upload, 0, "page", 1);
    await insertSegment(pool, upload, 1, "sheet", 1);
    await expect(insertSegment(pool, upload, 2, "page", 1)).rejects.toMatchObject({ code: "23505", constraint: "attachment_segments_kind_number_uq" });
  });

  it("one segment per (upload, ord)", async () => {
    const { pool } = await freshDb();
    const { upload } = await seedUpload(pool);
    await pool.query(`insert into attachment_extractions (upload_id, status, extractor_version) values ($1, 'done', 1)`, [upload]);
    await insertSegment(pool, upload, 0, "page", 1);
    await expect(insertSegment(pool, upload, 0, "slide", 2)).rejects.toMatchObject({ code: "23505", constraint: "attachment_segments_upload_id_ord_pk" });
  });

  it("numbers start at 1", async () => {
    const { pool } = await freshDb();
    const { upload } = await seedUpload(pool);
    await pool.query(`insert into attachment_extractions (upload_id, status, extractor_version) values ($1, 'done', 1)`, [upload]);
    await expect(insertSegment(pool, upload, 0, "page", 0)).rejects.toMatchObject({ code: "23514", constraint: "attachment_segments_number_chk" });
  });

  it("needs an extraction row", async () => {
    const { pool } = await freshDb();
    const { upload } = await seedUpload(pool);
    await expect(insertSegment(pool, upload, 0, "page", 1)).rejects.toMatchObject({ code: "23503" });
  });
});

describe("site_settings.attachment_ocr_mode", () => {
  it("defaults to sidecar and rejects other values", async () => {
    const { pool } = await freshDb();
    expect((await pool.query(`select attachment_ocr_mode from site_settings`)).rows).toEqual([{ attachment_ocr_mode: "sidecar" }]);
    await expect(pool.query(`update site_settings set attachment_ocr_mode = 'bogus'`))
      .rejects.toMatchObject({ code: "23514", constraint: "site_settings_attachment_ocr_mode_chk" });
    for (const mode of ["off", "model", "sidecar"]) await pool.query(`update site_settings set attachment_ocr_mode = $1`, [mode]);
  });
});

const seedItem = async (pool: Pool) => {
  const alice = (await pool.query(`insert into users (email, display_name) values ($1, 'Alice') returning id`, [`alice-sie-${randomUUID()}@example.com`])).rows[0].id as string;
  const item = (await pool.query(`insert into space_items (owner_id, kind, mime, size, file_name) values ($1, 'file', 'application/pdf', 100, 'a.pdf') returning id`, [alice])).rows[0].id as string;
  return { alice, item };
};

const insertItemSegment = (pool: Pool, item: string, ord: number, kind: string, number: number) =>
  pool.query(
    `insert into space_item_segments (item_id, ord, kind, number, format, source, text) values ($1, $2, $3, $4, 'text', 'text_layer', 'hello')`,
    [item, ord, kind, number],
  );

describe("space_item_extractions and space_item_segments", () => {
  it("have the same columns, types, defaults and CHECK expressions as the attachment tables", async () => {
    const { pool } = await freshDb();
    const columns = async (table: string, key: string) =>
      (await pool.query(
        `select column_name, data_type, is_nullable, column_default from information_schema.columns where table_name = $1 and column_name <> $2 order by column_name`,
        [table, key],
      )).rows;
    const checks = async (table: string) =>
      (await pool.query(
        `select substr(conname, length($1) + 2) as name, pg_get_constraintdef(oid) as def from pg_constraint where conrelid = $1::regclass and contype = 'c' order by conname`,
        [table],
      )).rows;
    expect(await columns("space_item_extractions", "item_id")).toEqual(await columns("attachment_extractions", "upload_id"));
    expect(await columns("space_item_segments", "item_id")).toEqual(await columns("attachment_segments", "upload_id"));
    expect(await checks("space_item_extractions")).toEqual(await checks("attachment_extractions"));
    expect(await checks("space_item_segments")).toEqual(await checks("attachment_segments"));
    expect(await checks("space_item_extractions")).toHaveLength(4);
    expect(await checks("space_item_segments")).toHaveLength(4);
  });

  it("keys: item_id is the primary key and cascades from space_items; segments cascade from their extraction row", async () => {
    const { pool } = await freshDb();
    const keys = async (table: string) =>
      (await pool.query(
        `select conname, contype, pg_get_constraintdef(oid) as def from pg_constraint where conrelid = $1::regclass and contype in ('p', 'u', 'f') order by contype, conname`,
        [table],
      )).rows;
    expect(await keys("space_item_extractions")).toEqual([
      { conname: "space_item_extractions_item_id_space_items_id_fk", contype: "f", def: "FOREIGN KEY (item_id) REFERENCES space_items(id) ON DELETE CASCADE" },
      { conname: "space_item_extractions_pkey", contype: "p", def: "PRIMARY KEY (item_id)" },
    ]);
    expect(await keys("space_item_segments")).toEqual([
      { conname: "space_item_segments_item_fk", contype: "f", def: "FOREIGN KEY (item_id) REFERENCES space_item_extractions(item_id) ON DELETE CASCADE" },
      { conname: "space_item_segments_item_id_ord_pk", contype: "p", def: "PRIMARY KEY (item_id, ord)" },
      { conname: "space_item_segments_kind_number_uq", contype: "u", def: "UNIQUE (item_id, kind, number)" },
    ]);
  });

  it("the text index has the same expression as the note body index", async () => {
    const { pool } = await freshDb();
    const def = async (name: string) => (await pool.query(`select indexdef from pg_indexes where indexname = $1`, [name])).rows[0]?.indexdef as string;
    expect(await def("space_item_segments_text_trgm_idx")).toMatch(/USING gin \(lower\(text\) gin_trgm_ops\)$/);
    expect(await def("nss_body_trgm_idx")).toMatch(/USING gin \(lower\(body\) gin_trgm_ops\)$/);
  });

  it("deleting the space item removes its extraction row and segments, and nothing else", async () => {
    const { pool } = await freshDb();
    const { item } = await seedItem(pool);
    const other = await seedItem(pool);
    for (const id of [item, other.item]) {
      await pool.query(`insert into space_item_extractions (item_id, status, extractor_version) values ($1, 'done', 1)`, [id]);
      await insertItemSegment(pool, id, 0, "page", 1);
    }
    await pool.query(`delete from space_items where id = $1`, [item]);
    expect((await pool.query(`select item_id from space_item_extractions`)).rows).toEqual([{ item_id: other.item }]);
    expect((await pool.query(`select item_id from space_item_segments`)).rows).toEqual([{ item_id: other.item }]);
  });

  it("a settled row needs an extractor_version", async () => {
    const { pool } = await freshDb();
    const { item } = await seedItem(pool);
    await expect(pool.query(`insert into space_item_extractions (item_id, status) values ($1, 'done')`, [item]))
      .rejects.toMatchObject({ code: "23514", constraint: "space_item_extractions_version_chk" });
    await pool.query(`insert into space_item_extractions (item_id, status) values ($1, 'pending')`, [item]);
    await pool.query(`update space_item_extractions set status = 'done', extractor_version = 1 where item_id = $1`, [item]);
  });

  it("rejects a status outside the list", async () => {
    const { pool } = await freshDb();
    const { item } = await seedItem(pool);
    await expect(pool.query(`insert into space_item_extractions (item_id, status, extractor_version) values ($1, 'running', 1)`, [item]))
      .rejects.toMatchObject({ code: "23514", constraint: "space_item_extractions_status_chk" });
  });

  it("one segment per (item, kind, number)", async () => {
    const { pool } = await freshDb();
    const { item } = await seedItem(pool);
    await pool.query(`insert into space_item_extractions (item_id, status, extractor_version) values ($1, 'done', 1)`, [item]);
    await insertItemSegment(pool, item, 0, "page", 1);
    await insertItemSegment(pool, item, 1, "sheet", 1);
    await expect(insertItemSegment(pool, item, 2, "page", 1)).rejects.toMatchObject({ code: "23505", constraint: "space_item_segments_kind_number_uq" });
  });

  it("one segment per (item, ord)", async () => {
    const { pool } = await freshDb();
    const { item } = await seedItem(pool);
    await pool.query(`insert into space_item_extractions (item_id, status, extractor_version) values ($1, 'done', 1)`, [item]);
    await insertItemSegment(pool, item, 0, "page", 1);
    await expect(insertItemSegment(pool, item, 0, "slide", 2)).rejects.toMatchObject({ code: "23505", constraint: "space_item_segments_item_id_ord_pk" });
  });

  it("numbers start at 1", async () => {
    const { pool } = await freshDb();
    const { item } = await seedItem(pool);
    await pool.query(`insert into space_item_extractions (item_id, status, extractor_version) values ($1, 'done', 1)`, [item]);
    await expect(insertItemSegment(pool, item, 0, "page", 0)).rejects.toMatchObject({ code: "23514", constraint: "space_item_segments_number_chk" });
  });

  it("needs an extraction row", async () => {
    const { pool } = await freshDb();
    const { item } = await seedItem(pool);
    await expect(insertItemSegment(pool, item, 0, "page", 1)).rejects.toMatchObject({ code: "23503" });
  });
});
