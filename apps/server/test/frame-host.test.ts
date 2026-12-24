import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { FRAME_HOST_PATH, type FrameScriptsPolicy } from "@knotebook/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { siteSettings } from "../src/db/schema.js";
import { frameHostCsp, frameHostDocument } from "../src/http/frame-host.js";
import { buildTestApp, testConfig } from "./helpers.js";

const FRAME_SOURCE = /^(https|http):\/\/[a-z0-9.-]+(:\d{1,5})?\/(frame-host|api\/(uploads|public\/notes|trash|space-items)\/)$/;

function directives(csp: string): Map<string, string> {
  return new Map(
    csp
      .split(";")
      .map((part) => part.trim())
      .filter((part) => part !== "")
      .map((part) => {
        const space = part.indexOf(" ");
        return space === -1 ? [part, ""] : [part.slice(0, space), part.slice(space + 1)];
      })
  );
}

describe("frame host route and the app's frame-src (#695)", () => {
  let webDist: string;

  beforeAll(() => {
    webDist = mkdtempSync(path.join(tmpdir(), "knotebook-frame-host-"));
    writeFileSync(path.join(webDist, "index.html"), "<!doctype html><title>knotebook spa</title>");
  });

  afterAll(() => {
    rmSync(webDist, { recursive: true, force: true });
  });

  const UNCHANGED_HEADERS = {
    "content-type": "text/html; charset=utf-8",
    "x-content-type-options": "nosniff",
    "referrer-policy": "no-referrer",
    "cache-control": "no-store",
    "x-robots-tag": "noindex",
  };

  function expectHeaders(res: { headers: Record<string, unknown> }, label: string): void {
    for (const [name, value] of Object.entries(UNCHANGED_HEADERS)) expect(res.headers[name], `${label} ${name}`).toBe(value);
    expect(res.headers["location"], label).toBeUndefined();
    expect(res.headers["set-cookie"], label).toBeUndefined();
  }

  it("static is served for every request that is not exactly mode=run, whatever the setting", async () => {
    const { app, db } = await buildTestApp({}, { webDist });
    for (const setting of ["off", "members", "everyone"] as FrameScriptsPolicy[]) {
      await db.update(siteSettings).set({ frameScripts: setting });
      for (const url of [
        `${FRAME_HOST_PATH}?mode=static`,
        FRAME_HOST_PATH,
        `${FRAME_HOST_PATH}?mode=RUN`,
        `${FRAME_HOST_PATH}?mode=run&mode=run`,
        `${FRAME_HOST_PATH}?mode=run&mode=static`,
        `${FRAME_HOST_PATH}?mode[]=run`,
        `${FRAME_HOST_PATH}?mode=`,
        `${FRAME_HOST_PATH}?other=run`,
      ]) {
        for (const accept of ["text/html", "*/*"]) {
          const res = await app.inject({ method: "GET", url, headers: { accept } });
          const label = `${setting} ${url}`;
          expect(res.statusCode, label).toBe(200);
          expect(res.body, label).toBe(frameHostDocument("static"));
          expect(res.headers["content-security-policy"], label).toBe(frameHostCsp("static"));
          expectHeaders(res, label);
        }
      }
    }
  });

  it("mode=run with members serves the run CSP and data-mode run", async () => {
    const { app, db } = await buildTestApp({}, { webDist });
    await db.update(siteSettings).set({ frameScripts: "members" });
    for (const url of [`${FRAME_HOST_PATH}?mode=run`, `${FRAME_HOST_PATH}?mode=run&extra=1`]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode, url).toBe(200);
      expect(res.body, url).toBe(frameHostDocument("run"));
      expect(res.body).toContain('data-mode="run"');
      expect(res.headers["content-security-policy"], url).toBe(frameHostCsp("run"));
      expectHeaders(res, url);
    }
  });

  it("everyone serves run", async () => {
    const { app, db } = await buildTestApp({}, { webDist });
    await db.update(siteSettings).set({ frameScripts: "everyone" });
    const res = await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}?mode=run` });
    expect(res.body).toBe(frameHostDocument("run"));
    expect(res.headers["content-security-policy"]).toBe(frameHostCsp("run"));
  });

  it("mode=run with off serves the static CSP and data-mode static", async () => {
    const { app, db } = await buildTestApp({}, { webDist });
    await db.update(siteSettings).set({ frameScripts: "off" });
    const res = await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}?mode=run` });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(frameHostDocument("static"));
    expect(res.body).toContain('data-mode="static"');
    expect(res.headers["content-security-policy"]).toBe(frameHostCsp("static"));
    expectHeaders(res, "off");
  });

  it("mode=run with the site_settings row missing serves static", async () => {
    const { app, db } = await buildTestApp({}, { webDist });
    await db.delete(siteSettings);
    const res = await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}?mode=run` });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(frameHostDocument("static"));
    expect(res.headers["content-security-policy"]).toBe(frameHostCsp("static"));
  });

  it("a setting changed to off stops the next mode=run request from running", async () => {
    const { app, db } = await buildTestApp({}, { webDist });
    await db.update(siteSettings).set({ frameScripts: "members" });
    expect((await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}?mode=run` })).body).toBe(frameHostDocument("run"));
    await db.update(siteSettings).set({ frameScripts: "off" });
    expect((await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}?mode=run` })).body).toBe(frameHostDocument("static"));
  });

  it("mode=static is served without the site_settings row", async () => {
    const { app, db } = await buildTestApp({}, { webDist });
    await db.delete(siteSettings);
    const res = await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}?mode=static` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-security-policy"]).toBe(frameHostCsp("static"));
  });

  it("GET /frame-host is the same without a built web app", async () => {
    const { app, db } = await buildTestApp();
    await db.update(siteSettings).set({ frameScripts: "off" });
    const res = await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}?mode=run` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-security-policy"]).toBe(frameHostCsp("static"));
  });

  it("GET of an SPA path with Host 127.0.0.1:<port> lists both origins in frame-src", async () => {
    const { app } = await buildTestApp({}, { webDist });
    const res = await app.inject({ method: "GET", url: "/notes/abc", headers: { accept: "text/html", host: "127.0.0.1:3100" } });
    expect(res.statusCode).toBe(200);
    expect(res.body).toContain("knotebook spa");
    const frameSrc = directives(res.headers["content-security-policy"] as string).get("frame-src");
    const paths = ["/frame-host", "/api/uploads/", "/api/public/notes/", "/api/trash/", "/api/space-items/"];
    expect(frameSrc).toBe(
      [...paths.map((p) => `http://localhost:3000${p}`), ...paths.map((p) => `http://127.0.0.1:3100${p}`)].join(" ")
    );
  });

  it("hostile forwarded headers under trustProxy cannot add directives or sources", async () => {
    const { app } = await buildTestApp({ config: { ...testConfig, trustProxy: true } }, { webDist });
    const get = (headers: Record<string, string>) =>
      app.inject({ method: "GET", url: "/notes/abc", headers: { accept: "text/html", ...headers } });

    const baseline = await get({});
    expect(baseline.statusCode).toBe(200);
    const baselineNames = [...directives(baseline.headers["content-security-policy"] as string).keys()].sort();
    expect(baselineNames).toContain("frame-src");

    const hostile: Record<string, string>[] = [
      { "x-forwarded-proto": "https; worker-src *" },
      { "x-forwarded-proto": "javascript" },
      { "x-forwarded-proto": "http, https; script-src *" },
      { "x-forwarded-host": "evil.test; script-src *" },
      { "x-forwarded-host": "evil.test, other.test; frame-src *" },
      { "x-forwarded-host": "evil.test,other.test" },
      { "x-forwarded-host": "evil.test/ *" },
      { "x-forwarded-host": "[::1]:3000" },
      { host: "a b" },
      { host: "a.test; script-src *" },
      { "x-forwarded-host": "h.test:8443", "x-forwarded-proto": "https; worker-src *" },
    ];
    for (const headers of hostile) {
      const label = JSON.stringify(headers);
      const res = await get(headers);
      expect(res.statusCode, label).toBe(200);
      const csp = res.headers["content-security-policy"] as string;
      const parsed = directives(csp);
      expect([...parsed.keys()].sort(), label).toEqual(baselineNames);
      for (const [name, value] of parsed) {
        if (name !== "frame-src") expect(value, `${label} ${name}`).toBe(directives(baseline.headers["content-security-policy"] as string).get(name));
      }
      const sources = parsed.get("frame-src")!.split(" ");
      expect(sources.length === 5 || sources.length === 10, label).toBe(true);
      for (const source of sources) expect(source, label).toMatch(FRAME_SOURCE);
      expect(sources.slice(0, 5).every((source) => source.startsWith("http://localhost:3000/")), label).toBe(true);
      expect(csp, label).not.toContain("*");
      expect(csp, label).not.toMatch(/evil\.test;|worker-src|javascript:/);
    }
  });
});
