/**
 * A permanent delete must lock a note's reference rows before its reference events, like every other writer of both tables. Each case holds a
 * reference row in one transaction, lets the delete queue behind it, then touches the event row from the holder: if the delete had taken the
 * event row first (the cascade from notes does), the holder's second statement would deadlock (40P01) instead of committing.
 */
import { describe, expect, it } from "vitest";
import type { Pool, PoolClient } from "pg";
import { deleteNotesInTx } from "../src/notes/tx/delete-notes.js";
import { freshDb } from "./helpers.js";
import { waitForBlockedOrSettled } from "./group-helpers.js";

async function seed(pool: Pool) {
  const user = (await pool.query(`insert into users (email, display_name) values ('alice-lock@example.com', 'A') returning id`)).rows[0].id as string;
  const note = (await pool.query(`insert into notes (owner_id) values ($1) returning id`, [user])).rows[0].id as string;
  const link = async (url: string) =>
    (await pool.query(`insert into space_items (owner_id, kind, url) values ($1, 'link', $2) returning id`, [user, url])).rows[0].id as string;
  const g = await link("https://g.example/");
  const r = await link("https://r.example/");
  const ref = (await pool.query(`insert into note_references (note_id, target_item_id) values ($1, $2) returning id`, [note, g])).rows[0].id as string;
  await pool.query(
    `insert into note_reference_events (note_id, user_id, action, source, reference_id, target_kind, target_id) values ($1, $2, 'add_link', 'mcp', $3, 'link', $4)`,
    [note, user, ref, g],
  );
  return { note, g, r };
}

// drizzle wraps the driver's error, so the SQLSTATE is on `cause`.
const sqlState = (e: { code?: string; cause?: { code?: string } }) => e.code ?? e.cause?.code ?? String(e);

async function raceWithPurge(
  setup: { pool: Pool; db: Awaited<ReturnType<typeof freshDb>>["db"] },
  note: string,
  first: (c: PoolClient) => Promise<unknown>,
  second: (c: PoolClient) => Promise<unknown>,
) {
  const holder = await setup.pool.connect();
  try {
    await holder.query("begin");
    await first(holder);
    const purge = setup.db.transaction(tx => deleteNotesInTx(tx, [note]));
    purge.catch(() => {});
    const interleave = await waitForBlockedOrSettled(setup.pool, purge);
    const secondResult = await second(holder).then(() => "ok", sqlState);
    await holder.query(secondResult === "ok" ? "commit" : "rollback");
    const purgeResult = await purge.then(() => "ok", sqlState);
    return { interleave, secondResult, purgeResult };
  } finally {
    holder.release();
  }
}

describe("reference rows are locked before reference events", () => {
  it("a group transfer's link merge (references, then events) and a permanent delete of a note that references the link both commit", async () => {
    const setup = await freshDb();
    const { note, g, r } = await seed(setup.pool);
    const out = await raceWithPurge(
      setup,
      note,
      c => c.query(`update note_references set target_item_id = $1 where target_item_id = $2`, [r, g]),
      c => c.query(`update note_reference_events set target_id = $1 where target_id = $2 and target_kind = 'link'`, [r, g]),
    );
    expect(out).toEqual({ interleave: "blocked", secondResult: "ok", purgeResult: "ok" });
    const left = await setup.pool.query(`select (select count(*)::int from notes) as notes, (select count(*)::int from note_references) as refs, (select count(*)::int from note_reference_events) as events`);
    expect(left.rows[0]).toEqual({ notes: 0, refs: 0, events: 0 });
  });

  it("a library delete holding the reference row and a permanent delete of the referencing note both commit", async () => {
    const setup = await freshDb();
    const { note, g } = await seed(setup.pool);
    const out = await raceWithPurge(
      setup,
      note,
      c => c.query(`select id from note_references where target_item_id = $1 for update`, [g]),
      // Its cascade deletes the reference row and clears reference_id on the event row.
      c => c.query(`delete from space_items where id = $1`, [g]),
    );
    expect(out).toEqual({ interleave: "blocked", secondResult: "ok", purgeResult: "ok" });
    const left = await setup.pool.query(`select (select count(*)::int from notes) as notes, (select count(*)::int from space_items where id = $1) as items, (select count(*)::int from note_reference_events) as events`, [g]);
    expect(left.rows[0]).toEqual({ notes: 0, items: 0, events: 0 });
  });
});
