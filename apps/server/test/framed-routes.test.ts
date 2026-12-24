import { readFileSync } from "node:fs";
import { FRAME_HOST_PATH } from "@knotebook/shared";
import { describe, expect, it } from "vitest";
import { FRAMED_PATHS } from "../src/http/security-headers.js";
import { buildTestApp } from "./helpers.js";

// The app's frame-src allows these paths. A redirect from any of them to another same-origin page would be followed
// inside a frame and reopen the whole origin, so a new route here has to be added to this list on purpose.
const PINNED_FRAMED_GET_ROUTES = [
  "/api/public/notes/:handle/:slug",
  "/api/public/notes/:handle/:slug/uploads/:uploadId",
  "/api/public/notes/:token",
  "/api/public/notes/:token/uploads/:uploadId",
  "/api/space-items/:id/file",
  "/api/space-items/:id/referrers",
  "/api/trash/:id",
  "/api/trash/:id/uploads/:uploadId",
  "/api/uploads/:id",
  FRAME_HOST_PATH,
].sort();

const FILES_DEFINING_FRAMED_ROUTES = ["routes/uploads.ts", "routes/public.ts", "routes/trash.ts", "routes/space-items.ts", "http/frame-host.ts"];

function isFramed(url: string): boolean {
  return FRAMED_PATHS.some((framed) => (framed.endsWith("/") ? url.startsWith(framed) : url === framed));
}

async function collectGetRoutes(): Promise<string[]> {
  const { app } = await buildTestApp();
  const urls: string[] = [];
  app.addHook("onRoute", (route) => {
    const methods = Array.isArray(route.method) ? route.method : [route.method];
    if (methods.includes("GET")) urls.push(route.url);
  });
  await app.ready();
  return urls;
}

describe("routes under the app's frame-src paths (#695)", () => {
  it("routes under framed prefixes are pinned because a same-origin redirect there would reopen the whole origin", async () => {
    const urls = await collectGetRoutes();
    expect([...new Set(urls.filter(isFramed))].sort()).toEqual(PINNED_FRAMED_GET_ROUTES);
  });

  it("the hook saw routes at all", async () => {
    const urls = await collectGetRoutes();
    expect(urls).toContain("/api/uploads/:id");
    expect(urls).toContain("/api/notes/:id/comments");
  });

  it("files defining framed routes never redirect", () => {
    for (const file of FILES_DEFINING_FRAMED_ROUTES) {
      const source = readFileSync(new URL(`../src/${file}`, import.meta.url), "utf8");
      expect(source, file).not.toContain("redirect(");
      expect(source, file).not.toMatch(/\.code\(30[1-8]\)|header\(\s*["']location/i);
    }
  });
});
