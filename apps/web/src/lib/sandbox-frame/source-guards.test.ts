import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";

const root = `${process.cwd()}/src`;
const MODULE_DIR = "lib/sandbox-frame/";

// Matched against whole files, not lines: calls are often split after the opening parenthesis.
const SANDBOX_PATTERN = /\bsandbox\s*=|setAttribute\(\s*["'`]sandbox["'`]|\.sandbox\b/g;
const MESSAGE_PATTERN = /addEventListener\(\s*["'`]message["'`]|(?<![.\w$])onmessage\s*=|\b(?:window|self|globalThis)\s*\.\s*onmessage\s*=/g;

function files(dir: string, rel = ""): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const path = rel ? `${rel}/${entry.name}` : entry.name;
    if (entry.isDirectory()) out.push(...files(`${dir}/${entry.name}`, path));
    else out.push(path);
  }
  return out;
}

const all = files(root);
const sources = all.filter((path) => /\.tsx?$/.test(path) && !/\.test\./.test(path) && !path.split("/").includes("test"));
const outsideModule = sources.filter((path) => !path.startsWith(MODULE_DIR));
const insideModule = sources.filter((path) => path.startsWith(MODULE_DIR));

function scan(path: string, text: string, pattern: RegExp): string[] {
  const lines = text.split(/\r?\n/);
  return [...text.matchAll(pattern)].map((match) => {
    const line = text.slice(0, match.index).split("\n").length;
    return `${path}:${line}: ${lines[line - 1].trim()}`;
  });
}

function hits(paths: readonly string[], pattern: RegExp): string[] {
  return paths.flatMap((path) => scan(path, readFileSync(`${root}/${path}`, "utf8"), pattern));
}

describe("source guard: sandboxed frames", () => {
  it("allow-" + "same-origin appears nowhere in apps/web/src", () => {
    expect(hits(all, new RegExp("allow-" + "same-origin", "gi"))).toEqual([]);
  });

  it("sandbox= is set only in lib/sandbox-frame", () => {
    expect(hits(outsideModule, SANDBOX_PATTERN)).toEqual([]);
    expect([...new Set(hits(insideModule, SANDBOX_PATTERN).map((hit) => hit.split(":")[0]))].sort()).toEqual([
      `${MODULE_DIR}controller.ts`,
      `${MODULE_DIR}export-frame.ts`,
    ]);
  });

  it('window addEventListener("message") appears only in lib/sandbox-frame', () => {
    const serviceWorkerListener = /^lib\/push-entry\.ts:\d+: sw\.addEventListener\("message", onMessage\);$/;
    const outside = hits(outsideModule, MESSAGE_PATTERN);
    expect(outside.filter((hit) => !serviceWorkerListener.test(hit))).toEqual([]);
    expect(outside.filter((hit) => serviceWorkerListener.test(hit))).toHaveLength(1);
    expect(hits(insideModule, MESSAGE_PATTERN).map((hit) => hit.split(":")[0])).toEqual([`${MODULE_DIR}controller.ts`]);
  });

  it("the guards catch calls split over several lines", () => {
    const listener = 'const a = 1;\nwindow.addEventListener(\n  "message",\n  (event) => run(event),\n);\n';
    const handler = "const b = 2;\nwindow\n  .onmessage = run;\n";
    const attribute = 'const c = 3;\niframe.setAttribute(\n  "sandbox",\n  "allow-scripts",\n);\n';
    const property = "const d = 4;\niframe\n  .sandbox.add(token);\n";
    expect(scan("fixture.ts", listener, MESSAGE_PATTERN)).toEqual(["fixture.ts:2: window.addEventListener("]);
    expect(scan("fixture.ts", handler, MESSAGE_PATTERN)).toEqual(["fixture.ts:2: window"]);
    expect(scan("fixture.ts", attribute, SANDBOX_PATTERN)).toEqual(["fixture.ts:2: iframe.setAttribute("]);
    expect(scan("fixture.ts", property, SANDBOX_PATTERN)).toEqual(["fixture.ts:3: .sandbox.add(token);"]);
    expect(scan("fixture.ts", "x();\nonmessage = run;\n", MESSAGE_PATTERN)).toEqual(["fixture.ts:2: onmessage = run;"]);
    expect(scan("fixture.ts", "ws.onmessage = run;\nsocket\n  .onmessage = run;\n", MESSAGE_PATTERN)).toEqual([]);
  });

  // The e2e tests run in Chromium, which also takes an inherited value; WebKit takes it from the iframe element only.
  it("the theme's color-scheme is set on the iframe itself, for both themes", () => {
    const css = readFileSync(`${root}/index.css`, "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const rules = [...css.matchAll(/([^{}]*kn-sandbox-frame[^{}]*)\{([^{}]*)\}/g)].map((m) => [m[1].trim(), m[2].trim()]);
    expect(rules).toEqual([
      ["kn-sandbox-frame > iframe", "color-scheme: light;"],
      [".dark kn-sandbox-frame > iframe", "color-scheme: dark;"],
    ]);
  });

  it("reveal postMessage stays false", () => {
    const config = readFileSync(`${root}/present/reveal-config.ts`, "utf8");
    expect(config).toMatch(/^\s*postMessage: false,\r?$/m);
    expect(config).toMatch(/^\s*postMessageEvents: false,\r?$/m);
  });
});
