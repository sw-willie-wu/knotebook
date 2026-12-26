import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import "@/i18n/account-strings";
import "@/i18n/note-content-strings";
import "@/i18n/share-strings";
import "@/i18n/tags-strings";
import "@/i18n/trash-strings";
import enRaw from "./en.json?raw";
import zhTWRaw from "./zh-TW.json?raw";
import accountEnRaw from "./account.en.json?raw";
import accountZhTWRaw from "./account.zh-TW.json?raw";
import noteContentEnRaw from "./note-content.en.json?raw";
import noteContentZhTWRaw from "./note-content.zh-TW.json?raw";
import shareEnRaw from "./share.en.json?raw";
import shareZhTWRaw from "./share.zh-TW.json?raw";
import tagsEnRaw from "./tags.en.json?raw";
import tagsZhTWRaw from "./tags.zh-TW.json?raw";
import trashEnRaw from "./trash.en.json?raw";
import trashZhTWRaw from "./trash.zh-TW.json?raw";

/**
 * String packs that each consumer imports itself, so a component reached through several lazy chunks (the note page, the public page, the
 * trash preview, the presentation) always has its strings. Packs are registered only when a consumer loads, so a file that reads a pack key
 * without importing the pack renders the raw key whenever it is reached through a chunk that didn't load the pack.
 */

type Json = { [key: string]: string | Json };

const PACKS = [
  { name: "account", en: accountEnRaw, zhTW: accountZhTWRaw, minUsers: 9 },
  { name: "note-content", en: noteContentEnRaw, zhTW: noteContentZhTWRaw, minUsers: 20 },
  { name: "share", en: shareEnRaw, zhTW: shareZhTWRaw, minUsers: 3 },
  { name: "tags", en: tagsEnRaw, zhTW: tagsZhTWRaw, minUsers: 10 },
  { name: "trash", en: trashEnRaw, zhTW: trashZhTWRaw, minUsers: 6 },
] as const;

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => flattenKeys(child, prefix ? `${prefix}.${key}` : key));
}

// Objects of the pack that the main JSON doesn't have at all: code reaches their children with a template key (`share.slugError.${reason}`).
function packOnlyObjects(pack: Json, main: Json, prefix = ""): string[] {
  return Object.entries(pack).flatMap(([key, child]) => {
    if (typeof child === "string") return [];
    const path = prefix ? `${prefix}.${key}` : key;
    const inMain = main[key];
    return inMain === undefined ? [path] : typeof inMain === "string" ? [] : packOnlyObjects(child, inMain, path);
  });
}

/** Same as the other *-copy tests: `JSON.parse` keeps only the last of duplicate keys, so scan the raw text. */
function duplicateKeys(raw: string): string[] {
  const dups: string[] = [];
  const stack: { keys: Set<string> | null; expectKey: boolean }[] = [];
  for (let i = 0; i < raw.length; i++) {
    const ch = raw[i]!;
    const top = stack[stack.length - 1];
    if (ch === "{") stack.push({ keys: new Set(), expectKey: true });
    else if (ch === "[") stack.push({ keys: null, expectKey: false });
    else if (ch === "}" || ch === "]") stack.pop();
    else if (ch === ":" && top) top.expectKey = false;
    else if (ch === "," && top?.keys) top.expectKey = true;
    else if (ch === '"') {
      let j = i + 1;
      while (raw[j] !== '"') j += raw[j] === "\\" ? 2 : 1;
      if (top?.keys && top.expectKey) {
        const key = raw.slice(i + 1, j);
        if (top.keys.has(key)) dups.push(key);
        top.keys.add(key);
      }
      i = j;
    }
  }
  return dups;
}

function listNonTestSources(): string[] {
  return readdirSync(`${process.cwd()}/src`, { recursive: true, encoding: "utf8" })
    .map((p) => `src/${p.replace(/\\/g, "/")}`)
    .filter((p) => /\.tsx?$/.test(p) && !/\.test\.tsx?$/.test(p) && !p.startsWith("src/test/"));
}

const sources = listNonTestSources().map((path) => ({ path, code: readFileSync(`${process.cwd()}/${path}`, "utf8") }));

describe.each(PACKS)("$name bundle", ({ name, en, zhTW, minUsers }) => {
  const packEn = JSON.parse(en) as Json;
  const packZhTW = JSON.parse(zhTW) as Json;

  it("both locales have the same key set", () => {
    expect(flattenKeys(packZhTW).sort()).toEqual(flattenKeys(packEn).sort());
  });

  it("shares no key with the main JSON", () => {
    for (const [raw, pack] of [
      [enRaw, packEn],
      [zhTWRaw, packZhTW],
    ] as const) {
      const main = new Set(flattenKeys(JSON.parse(raw)));
      expect(flattenKeys(pack).filter((k) => main.has(k))).toEqual([]);
    }
  });

  it.each([
    ["en", en],
    ["zh-TW", zhTW],
  ] as const)("%s: no duplicate key within one object", (_lng, raw) => {
    expect(duplicateKeys(raw)).toEqual([]);
  });

  it("resolves in both locales once registered", () => {
    for (const [lng, pack] of [
      ["en", packEn],
      ["zh-TW", packZhTW],
    ] as const) {
      for (const key of flattenKeys(pack)) {
        expect(i18n.exists(key, { lng }), `${lng} ${key}`).toBe(true);
      }
    }
  });

  it("every non-test file that reads one of its keys imports it", () => {
    // Plural keys are read without their suffix (`t("trash.header", { count })`).
    const keys = [...new Set(flattenKeys(packEn).map((k) => k.replace(/_(zero|one|two|few|many|other)$/, "")))];
    const templates = packOnlyObjects(packEn, JSON.parse(enRaw) as Json).map((p) => `\`${p}.\${`);
    const importer = new RegExp(`^import\\s+["']@/i18n/${name}-strings["'];?\\s*$`, "m");
    const users = sources.filter(
      ({ path, code }) =>
        path !== `src/i18n/${name}-strings.ts` &&
        (keys.some((k) => ['"', "'", "`"].some((q) => code.includes(`${q}${k}${q}`))) || templates.some((t) => code.includes(t))),
    );
    expect(users.length, "the scan found fewer users than expected: is it still matching?").toBeGreaterThanOrEqual(minUsers);
    expect(
      users.filter(({ code }) => !importer.test(code)).map(({ path }) => path),
      `These files read a key from ${name}.*.json without importing @/i18n/${name}-strings. Import it there, or move the key back to en.json / zh-TW.json if the entry bundle reads it.`,
    ).toEqual([]);
  });
});
