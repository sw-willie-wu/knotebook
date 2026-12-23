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

  it("has a partial index on pending rows", async () => {
    const { pool } = await freshDb();
    const { rows } = await pool.query(`select indexdef from pg_indexes where tablename = 'attachment_extractions' and indexname = 'attachment_extractions_pending_idx'`);
    expect(rows[0]?.indexdef).toBe(
      `CREATE INDEX attachment_extractions_pending_idx ON public.attachment_extractions USING btree (status) WHERE (status = 'pending'::text)`,
    );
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
