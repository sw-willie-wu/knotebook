import { createHash } from "node:crypto";
import Fastify, { type FastifyInstance } from "fastify";
import { FRAME_HOST_PATH, frameThemeStyle } from "@knotebook/shared";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import {
  FRAME_HOST_BOOTSTRAP,
  frameHostCsp,
  frameHostDocument,
  frameHostMode,
  frameHostRoutes,
} from "../../src/http/frame-host.js";
import type { Db } from "../../src/db/index.js";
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
        `<!doctype html><html data-mode="${mode}"><head><meta charset="utf-8">${frameThemeStyle("")}<script>${FRAME_HOST_BOOTSTRAP}</script></head><body></body></html>`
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

  it("frameHostMode is run only for the string run and a members or everyone policy", () => {
    const policies = ["off", "members", "everyone", undefined, "bogus", "", "MEMBERS", null, 1];
    const queries: [unknown, boolean][] = [
      [{ mode: "run" }, true],
      [{ mode: "run", other: "x" }, true],
      [{ mode: "RUN" }, false],
      [{ mode: "Run" }, false],
      [{ mode: " run" }, false],
      [{ mode: ["run", "run"] }, false],
      [{ mode: ["static", "run"] }, false],
      [{ mode: "static" }, false],
      [{ mode: "" }, false],
      [{}, false],
      [undefined, false],
      [null, false],
      ["mode=run", false],
    ];
    for (const [query, wantsRun] of queries) {
      for (const policy of policies) {
        const expected = wantsRun && (policy === "members" || policy === "everyone") ? "run" : "static";
        expect(frameHostMode(query, policy as string | undefined), `${JSON.stringify(query)} x ${String(policy)}`).toBe(expected);
      }
    }
  });
});

type Setting = { frameScripts: string } | undefined | Error;

function fakeDb(state: { setting: Setting; reads: number }): Db {
  const chain = {
    from: () => chain,
    where: () => chain,
    limit: async () => {
      state.reads += 1;
      if (state.setting instanceof Error) throw state.setting;
      return state.setting ? [state.setting] : [];
    },
  };
  return { select: () => chain } as unknown as Db;
}

describe(`GET ${FRAME_HOST_PATH}`, () => {
  let app: FastifyInstance;
  const state: { setting: Setting; reads: number } = { setting: { frameScripts: "off" }, reads: 0 };

  beforeAll(async () => {
    app = Fastify({ logger: false });
    await app.register(frameHostRoutes({ db: fakeDb(state) }));
    await app.ready();
  });

  afterAll(async () => {
    await app.close();
  });

  it("CSP and data-mode always agree", async () => {
    const queries = ["", "?mode=run", "?mode=RUN", "?mode=run&mode=run", "?mode=run&mode=static", "?mode=static", "?mode=", "?mode[]=run", "?mode=run&x=1"];
    for (const setting of ["off", "members", "everyone", "bogus"]) {
      state.setting = { frameScripts: setting };
      for (const query of queries) {
        const res = await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}${query}` });
        const mode = dataModeOf(res.body) as "static" | "run";
        const expected = query === "?mode=run" || query === "?mode=run&x=1" ? (setting === "members" || setting === "everyone" ? "run" : "static") : "static";
        expect(mode, `${setting} ${query}`).toBe(expected);
        expect(res.body).toBe(frameHostDocument(mode));
        expect(res.headers["content-security-policy"], `${setting} ${query}`).toBe(frameHostCsp(mode));
      }
    }
  });

  it("mode=run with a members or everyone setting serves the run CSP and data-mode run", async () => {
    for (const setting of ["members", "everyone"]) {
      state.setting = { frameScripts: setting };
      const res = await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}?mode=run` });
      expect(res.statusCode).toBe(200);
      expect(dataModeOf(res.body)).toBe("run");
      expect(res.headers["content-security-policy"]).toBe(RUN_CSP);
    }
  });

  it("mode=run with off, an unknown value, a missing row or a failing read serves static", async () => {
    const failures: Setting[] = [{ frameScripts: "off" }, { frameScripts: "bogus" }, { frameScripts: "" }, undefined, new Error("connection lost")];
    for (const setting of failures) {
      state.setting = setting;
      const res = await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}?mode=run` });
      expect(res.statusCode, String(setting)).toBe(200);
      expect(dataModeOf(res.body), String(setting)).toBe("static");
      expect(res.headers["content-security-policy"], String(setting)).toBe(STATIC_CSP_FOR(BOOTSTRAP_HASH));
      expect(res.body, String(setting)).toBe(frameHostDocument("static"));
    }
  });

  it("the setting is read once per mode=run request and never for anything else", async () => {
    state.setting = { frameScripts: "members" };
    state.reads = 0;
    for (const query of ["", "?mode=static", "?mode=RUN", "?mode=run&mode=run", "?mode=", "?mode[]=run"]) {
      await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}${query}` });
    }
    expect(state.reads).toBe(0);
    await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}?mode=run` });
    expect(state.reads).toBe(1);
    await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}?mode=run` });
    expect(state.reads).toBe(2);
  });

  it("a changed setting takes effect on the next request", async () => {
    state.setting = { frameScripts: "members" };
    expect(dataModeOf((await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}?mode=run` })).body)).toBe("run");
    state.setting = { frameScripts: "off" };
    expect(dataModeOf((await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}?mode=run` })).body)).toBe("static");
  });

  it("run and static responses differ only in the CSP and the body", async () => {
    state.setting = { frameScripts: "members" };
    const staticRes = await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}?mode=static` });
    const runRes = await app.inject({ method: "GET", url: `${FRAME_HOST_PATH}?mode=run` });
    const without = (headers: Record<string, unknown>) => {
      const { "content-security-policy": _csp, "content-length": _length, date: _date, ...rest } = headers;
      return rest;
    };
    expect(without(runRes.headers)).toEqual(without(staticRes.headers));
    expect(runRes.headers["cache-control"]).toBe("no-store");
  });

  it("GET /frame-host sends the documented headers and status 200", async () => {
    state.setting = { frameScripts: "off" };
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
    state.setting = { frameScripts: "off" };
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
    state.setting = { frameScripts: "off" };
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
