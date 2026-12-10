import { describe, it, expect } from "vitest";
import { freshDb } from "./helpers.js";
import { loadOrCreateVapidKeys, vapidSubject } from "../src/push/vapid.js";

describe("VAPID keys", () => {
  it("loads the same key pair on every call and from concurrent first calls", async () => {
    const { db, pool } = await freshDb();
    const [a, b] = await Promise.all([loadOrCreateVapidKeys(db), loadOrCreateVapidKeys(db)]);
    expect(a).toEqual(b);
    expect(a.publicKey).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(a.privateKey).toMatch(/^[A-Za-z0-9_-]+$/);
    expect((await pool.query("select count(*)::int as n from push_vapid_keys")).rows[0].n).toBe(1);
    expect(await loadOrCreateVapidKeys(db)).toEqual(a);
  });

  it("uses the origin as subject on https and a placeholder mailto on loopback", () => {
    expect(vapidSubject(new URL("https://notes.example.test/"))).toBe("https://notes.example.test");
    expect(vapidSubject(new URL("http://localhost:3000"))).toBe("mailto:push@knotebook.invalid");
  });
});
