import { FRAME_HOST_PATH, FRAME_THEME_SOURCE } from "@knotebook/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import type { Db } from "../db/index.js";
import { siteSettings } from "../db/schema.js";
import { inlineScriptHashes } from "./security-headers.js";

export type FrameHostMode = "static" | "run";

// ES5 with no dependencies; the parent's message protocol lives in apps/web/src/lib/sandbox-frame.
// The inserted-script and data: checks only notice a proxy that removed or loosened this route's policy; the isolation
// itself comes from the sandbox (iframe attribute and CSP), which holds without them.
// Static mode parses the source once and imports that tree: serialising and parsing again would let parser
// differentials bring stripped elements back, and imported scripts are already marked started, so none runs.
export const FRAME_HOST_BOOTSTRAP = `
(function () {
  var parentWindow = window.parent;
  if (parentWindow === window) return;
  var run = document.documentElement.getAttribute("data-mode") === "run";
  var unprotected = false;
  if (!run) {
    window.__knotebookFrameInline = false;
    var check = document.createElement("script");
    check.text = "window.__knotebookFrameInline = true";
    document.head.appendChild(check);
    unprotected = window.__knotebookFrameInline === true;
  }
  function refuse() {
    parentWindow.postMessage({ type: "frame-unprotected" }, "*");
  }
  function show(source) {
    var html = (${FRAME_THEME_SOURCE.metaPattern}.test(source) ? "" : ${JSON.stringify(FRAME_THEME_SOURCE.style)}) + source;
    if (run) {
      document.open();
      document.write("<!doctype html>" + html);
      document.close();
      return;
    }
    var parsed = new DOMParser().parseFromString("<!doctype html>" + html, "text/html");
    var strip = parsed.querySelectorAll("iframe,frame,frameset,object,embed,fencedframe,portal,noscript,link,meta[http-equiv]");
    for (var i = 0; i < strip.length; i++) strip[i].parentNode.removeChild(strip[i]);
    document.open();
    document.write("<!doctype html><html><head></head><body></body></html>");
    document.close();
    document.replaceChild(document.importNode(parsed.documentElement, true), document.documentElement);
  }
  function listen() {
    window.addEventListener("message", function onMessage(event) {
      var data = event.data;
      if (event.source !== parentWindow || data === null || typeof data !== "object" || typeof data.html !== "string") return;
      window.removeEventListener("message", onMessage);
      show(data.html);
    });
    parentWindow.postMessage({ type: "frame-ready", mode: run ? "run" : "static" }, "*");
  }
  fetch("data:,").then(refuse, function () {
    if (unprotected) refuse();
    else listen();
  });
})();
`;

// The empty page carries the theme style too: without it a dark theme shows a white box until the source arrives.
function hostDocument(mode: FrameHostMode): string {
  return `<!doctype html><html data-mode="${mode}"><head><meta charset="utf-8">${FRAME_THEME_SOURCE.style}<script>${FRAME_HOST_BOOTSTRAP}</script></head><body></body></html>`;
}

const DOCUMENTS: Readonly<Record<FrameHostMode, string>> = { static: hostDocument("static"), run: hostDocument("run") };

function bootstrapHash(): string {
  const hashes = [...new Set([...inlineScriptHashes(DOCUMENTS.static), ...inlineScriptHashes(DOCUMENTS.run)])];
  const counts = [DOCUMENTS.static, DOCUMENTS.run].map((html) => (html.match(/<script/gi) ?? []).length);
  if (hashes.length !== 1 || counts.some((count) => count !== 1)) {
    throw new Error("frame host document must hold exactly one inline script, the same in both modes");
  }
  return hashes[0]!;
}

const HOST_CSP_HEAD =
  "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; media-src data: blob:; font-src data:; base-uri 'none'; form-action 'none'";
// The sandbox token caps whatever the iframe's own sandbox attribute says, so a parent-side mistake can't make the document same-origin.
const HOST_CSP_TAIL = "frame-ancestors 'self'; sandbox allow-scripts";

const CSP: Readonly<Record<FrameHostMode, string>> = {
  static: `${HOST_CSP_HEAD}; script-src ${bootstrapHash()}; ${HOST_CSP_TAIL}`,
  // No hash here: a hash in script-src turns 'unsafe-inline' off.
  run: `${HOST_CSP_HEAD}; script-src 'unsafe-inline' 'unsafe-eval' 'wasm-unsafe-eval'; ${HOST_CSP_TAIL}`,
};

export function frameHostDocument(mode: FrameHostMode): string {
  return DOCUMENTS[mode];
}

export function frameHostCsp(mode: FrameHostMode): string {
  return CSP[mode];
}

function wantsRun(query: unknown): boolean {
  return typeof query === "object" && query !== null && (query as { mode?: unknown }).mode === "run";
}

// The policy column is a plain string, so only the two known values that allow scripts may run; anything else is static.
export function frameHostMode(query: unknown, policy: string | undefined): FrameHostMode {
  return wantsRun(query) && (policy === "members" || policy === "everyone") ? "run" : "static";
}

// The body and every header are constants chosen by the mode: nothing from the request may be echoed into a document
// that the app's frame-src trusts.
export function frameHostRoutes(deps: { db: Db }) {
  async function readPolicy(): Promise<string | undefined> {
    const [row] = await deps.db.select({ frameScripts: siteSettings.frameScripts }).from(siteSettings).where(eq(siteSettings.singleton, true)).limit(1);
    return row?.frameScripts;
  }

  return async function register(app: FastifyInstance): Promise<void> {
    app.get(FRAME_HOST_PATH, async (request, reply) => {
      let policy: string | undefined;
      if (wantsRun(request.query)) {
        // A failed read serves the static page: a 500 is something an embedding page could misread as a broken frame.
        try {
          policy = await readPolicy();
        } catch (err) {
          request.log.warn({ err }, "frame host could not read the scripts setting; serving static");
        }
      }
      const mode = frameHostMode(request.query, policy);
      return reply
        .header("content-type", "text/html; charset=utf-8")
        .header("content-security-policy", frameHostCsp(mode))
        .header("referrer-policy", "no-referrer")
        .header("cache-control", "no-store")
        .header("x-robots-tag", "noindex")
        .send(frameHostDocument(mode));
    });
  };
}
