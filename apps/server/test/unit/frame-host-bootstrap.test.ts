import vm from "node:vm";
import { JSDOM } from "jsdom";
import { frameThemeStyle } from "@knotebook/shared";
import { describe, expect, it, vi } from "vitest";
import { FRAME_HOST_BOOTSTRAP, frameHostDocument, type FrameHostMode } from "../../src/http/frame-host.js";

// Runs the exact string the server sends. The document comes from frameHostDocument, but jsdom does not run its inline
// copy ("outside-only"; under "dangerously" that copy sees a top-level window and returns), so only the vm run below acts.

const THEME_STYLE = frameThemeStyle("");

type Listener = (event: { source: unknown; data: unknown }) => void;

interface Harness {
  dom: JSDOM;
  posted: unknown[];
  listeners: Listener[];
  added: ReturnType<typeof vi.fn>;
  removed: ReturnType<typeof vi.fn>;
  fetch: ReturnType<typeof vi.fn>;
  open: ReturnType<typeof vi.fn>;
  write: ReturnType<typeof vi.fn>;
  close: ReturnType<typeof vi.fn>;
  importNode: ReturnType<typeof vi.fn>;
  parse: ReturnType<typeof vi.fn>;
  parentWindow: { postMessage: (data: unknown, target: string) => void };
  run(): Promise<void>;
  dispatch(event: { source: unknown; data: unknown }): void;
}

function harness(options: { mode: FrameHostMode; topLevel?: boolean; dataFetch?: "reject" | "resolve"; runScripts?: "outside-only" | "dangerously" }): Harness {
  const dom = new JSDOM(frameHostDocument(options.mode), { runScripts: options.runScripts ?? "outside-only" });
  const win = dom.window;
  const doc = win.document;
  const posted: unknown[] = [];
  const listeners: Listener[] = [];
  const parentWindow = {
    postMessage: (data: unknown, target: string) => {
      expect(target).toBe("*");
      posted.push(data);
    },
  };
  if (options.topLevel !== true) Object.defineProperty(win, "parent", { value: parentWindow, configurable: true });

  const added = vi.fn((type: string, listener: Listener) => {
    if (type === "message") listeners.push(listener);
  });
  const removed = vi.fn((type: string, listener: Listener) => {
    const at = listeners.indexOf(listener);
    if (type === "message" && at !== -1) listeners.splice(at, 1);
  });
  const fetch = vi.fn(() => (options.dataFetch === "resolve" ? Promise.resolve({}) : Promise.reject(new TypeError("blocked by CSP"))));
  Object.assign(win, { addEventListener: added, removeEventListener: removed, fetch });

  const open = vi.fn();
  const write = vi.fn();
  const close = vi.fn();
  const realImportNode = doc.importNode.bind(doc);
  const importNode = vi.fn((node: Node, deep?: boolean) => realImportNode(node, deep));
  Object.assign(doc, { open, write, close, importNode });

  const RealParser = win.DOMParser;
  const parse = vi.fn();
  class RecordingParser extends RealParser {
    override parseFromString(source: string, type: DOMParserSupportedType): Document {
      parse(source, type);
      return super.parseFromString(source, type);
    }
  }
  Object.assign(win, { DOMParser: RecordingParser });

  return {
    dom, posted, listeners, added, removed, fetch, open, write, close, importNode, parse, parentWindow,
    async run() {
      vm.runInContext(FRAME_HOST_BOOTSTRAP, dom.getInternalVMContext());
      await new Promise((resolve) => setTimeout(resolve, 0));
    },
    dispatch(event) {
      for (const listener of [...listeners]) listener(event);
    },
  };
}

describe("frame host bootstrap", () => {
  it("does nothing when it is the top-level window", async () => {
    const h = harness({ mode: "static", topLevel: true });
    await h.run();
    expect(h.fetch).not.toHaveBeenCalled();
    expect(h.added).not.toHaveBeenCalled();
    expect(h.dom.window.document.head.querySelectorAll("script")).toHaveLength(1);
  });

  for (const mode of ["static", "run"] as const) {
    it(`posts frame-ready with the mode after the guard passes (${mode})`, async () => {
      const h = harness({ mode });
      await h.run();
      expect(h.fetch).toHaveBeenCalledWith("data:,");
      expect(h.posted).toEqual([{ type: "frame-ready", mode }]);
      expect(h.listeners).toHaveLength(1);
    });

    it(`posts frame-unprotected and never accepts source when data: fetch resolves (${mode})`, async () => {
      const h = harness({ mode, dataFetch: "resolve" });
      await h.run();
      expect(h.posted).toEqual([{ type: "frame-unprotected" }]);
      expect(h.added).not.toHaveBeenCalled();
      expect(h.write).not.toHaveBeenCalled();
    });
  }

  it("posts frame-unprotected in static mode when an inserted inline script runs", async () => {
    const h = harness({ mode: "static", runScripts: "dangerously" });
    await h.run();
    expect(h.posted).toEqual([{ type: "frame-unprotected" }]);
    expect(h.added).not.toHaveBeenCalled();
  });

  it("the inserted-script check stays quiet when inserted scripts are blocked (control for the one above)", async () => {
    const h = harness({ mode: "static", runScripts: "outside-only" });
    await h.run();
    expect(h.posted).toEqual([{ type: "frame-ready", mode: "static" }]);
  });

  it("ignores messages from other sources", async () => {
    const h = harness({ mode: "static" });
    await h.run();
    const sibling = { postMessage: () => {} };
    for (const source of [sibling, h.dom.window, null, undefined]) h.dispatch({ source, data: { html: "<p>x</p>" } });
    expect(h.write).not.toHaveBeenCalled();
    expect(h.parse).not.toHaveBeenCalled();
    expect(h.listeners).toHaveLength(1);
  });

  it("ignores non-object data such as reveal's 'slide:start'", async () => {
    const h = harness({ mode: "run" });
    await h.run();
    for (const data of ["slide:start", "slide:stop", null, undefined, 42, true]) h.dispatch({ source: h.parentWindow, data });
    expect(h.write).not.toHaveBeenCalled();
    expect(h.listeners).toHaveLength(1);
  });

  it("ignores data without a string html", async () => {
    const h = harness({ mode: "run" });
    await h.run();
    for (const data of [{}, { html: 1 }, { html: null }, { html: ["<p>x</p>"] }, { type: "frame-ready" }]) {
      h.dispatch({ source: h.parentWindow, data });
    }
    expect(h.write).not.toHaveBeenCalled();
    expect(h.listeners).toHaveLength(1);
  });

  it("takes only the first message and removes its listener", async () => {
    const h = harness({ mode: "run" });
    await h.run();
    const listener = h.listeners[0]!;
    h.dispatch({ source: h.parentWindow, data: { html: "<p>first</p>" } });
    expect(h.removed).toHaveBeenCalledWith("message", listener);
    expect(h.listeners).toHaveLength(0);
    h.dispatch({ source: h.parentWindow, data: { html: "<p>second</p>" } });
    expect(h.write).toHaveBeenCalledTimes(1);
    expect(h.write).toHaveBeenCalledWith(`<!doctype html>${THEME_STYLE}<p>first</p>`);
  });

  it("static mode strips the ten kinds and imports the parsed tree", async () => {
    const h = harness({ mode: "static" });
    await h.run();
    const vectors = [
      '<iframe src="https://e.test/"></iframe>',
      '<frameset><frame src="https://e.test/"></frameset>',
      '<object data="https://e.test/"></object>',
      '<embed src="https://e.test/">',
      '<fencedframe src="https://e.test/"></fencedframe>',
      '<portal src="https://e.test/"></portal>',
      '<noscript><img src="https://e.test/n.png"></noscript>',
      '<link rel="prerender" href="https://e.test/">',
      '<link rel="stylesheet" href="https://e.test/s.css">',
      '<meta http-equiv="refresh" content="0;url=https://e.test/">',
    ].join("");
    const html = `<style>p{color:red}</style><meta name="viewport" content="width=device-width"><p id="kept">kept</p>${vectors}<svg><circle r="4"/></svg>`;
    h.dispatch({ source: h.parentWindow, data: { html } });

    expect(h.parse).toHaveBeenCalledTimes(1);
    expect(h.parse).toHaveBeenCalledWith(`<!doctype html>${THEME_STYLE}${html}`, "text/html");
    expect(h.open).toHaveBeenCalledTimes(1);
    expect(h.write).toHaveBeenCalledTimes(1);
    expect(h.write).toHaveBeenCalledWith("<!doctype html><html><head></head><body></body></html>");
    expect(h.close).toHaveBeenCalledTimes(1);
    expect(h.importNode).toHaveBeenCalledTimes(1);
    expect(h.importNode.mock.calls[0]![1]).toBe(true);
    expect((h.importNode.mock.calls[0]![0] as Element).localName).toBe("html");

    const doc = h.dom.window.document;
    expect(doc.documentElement).toBe(h.importNode.mock.results[0]!.value);
    expect(doc.querySelectorAll("iframe, frame, frameset, object, embed, fencedframe, portal, noscript, link, meta[http-equiv]")).toHaveLength(0);
    expect(doc.getElementById("kept")?.textContent).toBe("kept");
    expect([...doc.querySelectorAll("style")].map((s) => s.outerHTML)).toEqual([THEME_STYLE, "<style>p{color:red}</style>"]);
    expect(doc.querySelector('meta[name="viewport"]')).not.toBeNull();
    expect(doc.querySelector("svg circle")).not.toBeNull();
    expect(doc.querySelector("script")).toBeNull();
  });

  it.each(["static", "run"] as const)("a source with a color-scheme meta gets no theme style, and keeps its meta (%s)", async (mode) => {
    const h = harness({ mode });
    await h.run();
    const html = '<meta content="light" NAME = color-scheme><p>x</p>';
    h.dispatch({ source: h.parentWindow, data: { html } });
    if (mode === "run") expect(h.write).toHaveBeenCalledWith(`<!doctype html>${html}`);
    else {
      expect(h.parse).toHaveBeenCalledWith(`<!doctype html>${html}`, "text/html");
      expect(h.dom.window.document.querySelectorAll("style")).toHaveLength(0);
      expect(h.dom.window.document.querySelector("meta")?.getAttribute("content")).toBe("light");
    }
  });

  it.each(["static", "run"] as const)("the page before the source arrives carries the theme style (%s)", (mode) => {
    expect(frameHostDocument(mode)).toContain(THEME_STYLE);
  });

  it("a source that names its own html element, language and doctype keeps them behind the theme style", async () => {
    const h = harness({ mode: "static" });
    await h.run();
    h.dispatch({ source: h.parentWindow, data: { html: '<!doctype html><html lang="fr" class="page"><head><title>T</title></head><body class="b"><p>x</p></body></html>' } });
    const doc = h.dom.window.document;
    expect([doc.documentElement.lang, doc.documentElement.className, doc.body.className, doc.title]).toEqual(["fr", "page", "b", "T"]);
  });

  it("run mode writes the doctype plus the source", async () => {
    const h = harness({ mode: "run" });
    await h.run();
    const html = '<script>document.title = "x"</script><p onclick="go()">y</p>';
    h.dispatch({ source: h.parentWindow, data: { html } });
    expect(h.open).toHaveBeenCalledTimes(1);
    expect(h.write).toHaveBeenCalledWith(`<!doctype html>${THEME_STYLE}${html}`);
    expect(h.close).toHaveBeenCalledTimes(1);
    expect(h.parse).not.toHaveBeenCalled();
    expect(h.importNode).not.toHaveBeenCalled();
  });
});
