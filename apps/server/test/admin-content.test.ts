import { describe, expect, it } from "vitest";
import { sql } from "drizzle-orm";
import { siteSettings } from "../src/db/schema.js";
import { SITE_SETTINGS_MISSING_MESSAGE } from "../src/auth/tx/admin-site-settings.js";
import { adminApp, captureLogs, expectAdminOnly } from "./helpers/admin-auth.js";

type Built = Awaited<ReturnType<typeof adminApp>>;
const URL_ = "/api/admin/content-settings";
const get = (b: Built) => b.app.inject({ method: "GET", url: URL_, cookies: b.cookies });
const patch = (b: Built, payload: unknown) => b.app.inject({ method: "PATCH", url: URL_, cookies: b.cookies, payload: payload as object });
const dbRow = async (b: Built) => (await b.db.select().from(siteSettings))[0]!;

describe("read and update", () => {
  it("GET returns members by default", async () => {
    const b = await adminApp();
    const res = await get(b);
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json()).toEqual({ frameScripts: "members" });
  });

  it("PATCH by admin changes it and auth/config reflects it", async () => {
    const b = await adminApp();
    for (const value of ["off", "everyone", "members"]) {
      const res = await patch(b, { frameScripts: value });
      expect(res.statusCode, res.body).toBe(200);
      expect(res.json()).toEqual({ frameScripts: value });
      expect((await dbRow(b)).frameScripts).toBe(value);
      expect((await get(b)).json()).toEqual({ frameScripts: value });
      expect((await b.app.inject({ method: "GET", url: "/api/auth/config" })).json().frameScripts).toBe(value);
    }
  });
});

describe("permissions and input validation", () => {
  it("non-admin PATCH is 403, not signed in 401 (GET and PATCH)", async () => {
    const b = await adminApp();
    await expectAdminOnly(b.app, b.db, "GET", URL_);
    await expectAdminOnly(b.app, b.db, "PATCH", URL_, { frameScripts: "off" });
    expect((await dbRow(b)).frameScripts).toBe("members");
  });

  it.each([
    ["unknown value", { frameScripts: "all" }],
    ["wrong case", { frameScripts: "Off" }],
    ["boolean", { frameScripts: false }],
    ["null", { frameScripts: null }],
    ["missing key", {}],
  ])("invalid value (%s) is 400 invalid_body, DB unchanged", async (_n, body) => {
    const b = await adminApp();
    await patch(b, { frameScripts: "everyone" });
    const res = await patch(b, body);
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error.code).toBe("invalid_body");
    expect((await dbRow(b)).frameScripts).toBe("everyone");
  });

  it("extra key is 400", async () => {
    const b = await adminApp();
    const res = await patch(b, { frameScripts: "off", other: 1 });
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error.code).toBe("invalid_body");
    expect((await dbRow(b)).frameScripts).toBe("members");
  });
});

describe("storage", () => {
  it("CHECK constraint rejects an invalid value written directly", async () => {
    const b = await adminApp();
    await expect(b.db.$client.query(`update site_settings set frame_scripts = 'bogus'`)).rejects.toMatchObject({
      code: "23514",
      constraint: "site_settings_frame_scripts_chk",
    });
    expect((await dbRow(b)).frameScripts).toBe("members");
  });

  it("PATCH leaves the other setting columns unchanged and bumps updated_at", async () => {
    const b = await adminApp();
    await b.db.execute(sql`update site_settings set updated_at = now() - interval '1 hour'`);
    const before = await dbRow(b);
    const res = await patch(b, { frameScripts: "off" });
    expect(res.statusCode, res.body).toBe(200);
    const after = await dbRow(b);
    expect(after.updatedAt.getTime()).toBeGreaterThan(before.updatedAt.getTime());
    const strip = ({ frameScripts: _f, updatedAt: _u, ...rest }: typeof before) => rest;
    expect(strip(after)).toEqual(strip(before));
    expect(after.frameScripts).toBe("off");
  });
});

describe("site_settings row unreadable", () => {
  it("GET -> 500 internal, log { table: 'site_settings' }", async () => {
    const logs = captureLogs();
    const b = await adminApp({}, logs.options);
    await b.db.$client.query(`delete from site_settings`);
    const res = await get(b);
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: "internal", message: "Internal server error." } });
    expect(logs.lines.find(l => l.msg === SITE_SETTINGS_MISSING_MESSAGE)?.obj).toEqual({ table: "site_settings" });
  });

  it("PATCH -> 500 internal", async () => {
    const logs = captureLogs();
    const b = await adminApp({}, logs.options);
    await b.db.$client.query(`delete from site_settings`);
    const res = await patch(b, { frameScripts: "off" });
    expect(res.statusCode).toBe(500);
    expect(res.json()).toEqual({ error: { code: "internal", message: SITE_SETTINGS_MISSING_MESSAGE } });
    expect(logs.lines.find(l => l.msg === SITE_SETTINGS_MISSING_MESSAGE)?.obj).toEqual({ table: "site_settings" });
  });
});
