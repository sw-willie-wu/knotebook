import { createHash } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { FRAME_HOST_PATH } from "@knotebook/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FRAME_HOST_BOOTSTRAP,
  frameHostCsp,
  frameHostDocument,
  frameHostMode,
  frameHostRoutes,
} from "../../src/http/frame-host.js";
import { inlineScriptHashes } from "../../src/http/security-headers.js";

// Written out by hand, not built from the module's parts: these strings are the security boundary of #695.
const STATIC_CSP_FOR = (hash: string) =>
  "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'; " +
  `script-src 'sha256-${hash}'; frame-ancestors 'self'; sandbox allow-scripts`;
const RUN_CSP =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'; " +
  "script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; frame-ancestors 'self'; sandbox allow-scripts";

const STRIPPED_KINDS = ["iframe", "frame", "frameset", "object", "embed", "fencedframe", "portal", "noscript", "link", "meta[http-equiv]"];

function scriptsIn(html: string): string[] {
  return [...html.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi)].map((match) => match[1]!);
}

function sha256Base64(source: string): string {
  return createHash("sha256").update(source.replace(/\r\n?/g, "\n"), "utf8").digest("base64");
}

const BOOTSTRAP_HASH = sha256Base64(FRAME_HOST_BOOTSTRAP);

function dataModeOf(body: string): string | undefined {
  return /<html data-mode="([^"]*)">/.exec(body)?.[1];
}

describe("frame host strings", () => {
  it("static CSP string is exactly the documented one", () => {
    expect(frameHostCsp("static")).toBe(STATIC_CSP_FOR(BOOTSTRAP_HASH));
  });

  it("run CSP string is exactly the documented one", () => {
    expect(frameHostCsp("run")).toBe(RUN_CSP);
  });

  it("bootstrap hash is sha256 of the LF-normalised script and is the same for both data-mode variants", () => {
    for (const mode of ["static", "run"] as const) {
      const [script, ...rest] = scriptsIn(frameHostDocument(mode));
      expect(rest).toEqual([]);
      expect(script).toBe(FRAME_HOST_BOOTSTRAP);
      expect(sha256Base64(script!)).toBe(BOOTSTRAP_HASH);
      expect(inlineScriptHashes(frameHostDocument(mode))).toEqual([`'sha256-${BOOTSTRAP_HASH}'`]);
    }
    expect(FRAME_HOST_BOOTSTRAP).not.toMatch(/\r/);
    expect(frameHostDocument("static").replace('data-mode="static"', 'data-mode="run"')).toBe(frameHostDocument("run"));
  });

  it("host document holds exactly one inline script", () => {
    for (const mode of ["static", "run"] as const) {
      const html = frameHostDocument(mode);
      expect(html.match(/<script/gi)).toHaveLength(1);
      expect(html).toBe(
        `<!doctype html><html data-mode="${mode}"><head><meta charset="utf-8"><script>${FRAME_HOST_BOOTSTRAP}</script></head><body></body></html>`
      );
    }
  });

  it("strip selector is exactly the ten documented kinds", () => {
    const selectors = [...FRAME_HOST_BOOTSTRAP.matchAll(/querySelectorAll\("([^"]*)"\)/g)].map((match) => match[1]!);
    expect(selectors).toHaveLength(1);
    expect(selectors[0]!.split(",").map((part) => part.trim()).sort()).toEqual([...STRIPPED_KINDS].sort());
  });

  it("static parse prepends the doctype", () => {
    expect(FRAME_HOST_BOOTSTRAP).toContain('.parseFromString("<!doctype html>" + ');
    expect(FRAME_HOST_BOOTSTRAP).toContain('document.write("<!doctype html>" + ');
  });

  it("frameHostMode is static for run, RUN, repeated mode, missing mode", () => {
    for (const query of [{ mode: "run" }, { mode: "RUN" }, { mode: ["run", "run"] }, { mode: ["static", "run"] }, {}, undefined, null, "mode=run"]) {
      expect(frameHostMode(query), JSON.stringify(query)).toBe("static");
    }
  });
});

describe(`GET ${FRAME_HOST_PATH}`, () => {
  let app: FastifyInstance;

  beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(frameHostRoutes());
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it("CSP and data-mode always agree", async () => {
    for (const query of ["", "?mode=run", "?mode=RUN", "?mode=run&mode=run", "?mode=static", "?mode=", "?mode[]=run"]) {
      const res = await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}${query}` });
      const mode = dataModeOf(res.body);
      expect(mode, query).toBe("static");
      expect(res.headers["content-security-policy"], query).toBe(frameHostCsp(mode as "static"));
    }
  });

  it("GET /frame-host sends the documented headers and status 200", async () => {
    const res = await app.inject({ method: "GET", url: FRAME_HOST_PATH });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-type"]).toBe("text/html; charset=utf-8");
    expect(res.headers["content-security-policy"]).toBe(STATIC_CSP_FOR(BOOTSTRAP_HASH));
    expect(res.headers["referrer-policy"]).toBe("no-referrer");
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.headers["x-robots-tag"]).toBe("noindex");
    expect(res.headers["set-cookie"]).toBeUndefined();
    expect(res.headers["location"]).toBeUndefined();
    expect(res.body).toBe(frameHostDocument("static"));
  });

  it("nothing from the request reaches the body or a header", async () => {
    const marker = "zq-marker-7f3a";
    const res = await app.inject({
      method: "GET",
      url: `${FRAME_HOST_PATH}?mode=run&${marker}=<script>${marker}</script>&html=${marker}`,
      headers: {
        cookie: `knotebook_session=${marker}`,
        referer: `http://evil.test/${marker}`,
        "x-forwarded-host": `${marker}.test`,
        "x-forwarded-proto": `https; script-src ${marker}`,
        "user-agent": marker,
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.body).toBe(frameHostDocument("static"));
    for (const [name, value] of Object.entries(res.headers)) {
      expect(String(value), name).not.toContain(marker);
    }
  });

  it("HEAD /frame-host is 200 with the same CSP", async () => {
    const res = await app.inject({ method: "HEAD", url: `${FRAME_HOST_PATH}?mode=run` });
    expect(res.statusCode).toBe(200);
    expect(res.headers["content-security-policy"]).toBe(STATIC_CSP_FOR(BOOTSTRAP_HASH));
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.body).toBe("");
  });

  it("GET /frame-host never answers 3xx", async () => {
    for (const url of [`${FRAME_HOST_PATH}?mode=run&x=..%2F`, `${FRAME_HOST_PATH}/`, `${FRAME_HOST_PATH}?`, `${FRAME_HOST_PATH}?next=/`]) {
      const res = await app.inject({ method: "GET", url });
      expect(res.statusCode >= 300 && res.statusCode < 400, `${url} -> ${res.statusCode}`).toBe(false);
      expect(res.headers["location"], url).toBeUndefined();
    }
  });
});
