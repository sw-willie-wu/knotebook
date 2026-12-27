/**
 * Failure shape of the fuse, tested directly against `createPool` (`buildTestApp` uses `freshDb()`'s own pool and can't reach the wiring in `index.ts`).
 * The misuse it guards against: awaiting the same pool while holding a transaction connection. Without the fuse this hangs forever; with it those requests time out and reject and the pool recovers.
 */
import { describe, expect, it } from "vitest";
import type { PoolClient } from "pg";
import { createPool } from "../src/db/pool.js";
import { openAllConnections } from "./helpers.js";

describe("createPool (#175 fuse)", () => {
  it("max=2, timeout 300ms: awaiting the same pool while holding transaction connections -> timeout rejects, no permanent hang; later queries recover", async () => {
    const pool = createPool({ databaseUrl: process.env.TEST_DATABASE_URL!, databasePoolMax: 2, databasePoolConnectionTimeoutMs: 300 });
    const held: PoolClient[] = [];
    try {
      expect(pool.options.connectionTimeoutMillis).toBe(300);
      await openAllConnections(pool);
      while (held.length < 2) held.push(await pool.connect());
      for (const c of held) await c.query("begin");

      // Both connections stay held until both requests have a result: one released after the first timeout would go to a request whose timer is late, which then succeeds (#256).
      const outcomes = await Promise.allSettled(held.map(() => pool.query("select 2")));
      expect(outcomes.map(o => (o.status === "rejected" ? (o.reason as Error).message : "ok"))).toEqual(["timeout exceeded when trying to connect", "timeout exceeded when trying to connect"]);

      for (const c of held) await c.query("rollback");
      for (const c of held.splice(0)) c.release();
      await expect(pool.query("select 3 as n")).resolves.toMatchObject({ rows: [{ n: 3 }] });
      expect(pool.waitingCount).toBe(0);
    } finally {
      // `end()` waits for every borrowed connection, so one still held would turn a failure above into a test timeout.
      for (const c of held) c.release(true);
      await pool.end();
    }
  });
});
