import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import "@/i18n/management-strings";
import enRaw from "./en.json?raw";
import zhTWRaw from "./zh-TW.json?raw";
import managementEn from "./management.en.json";
import managementZhTW from "./management.zh-TW.json";
import managementEnRaw from "./management.en.json?raw";
import managementZhTWRaw from "./management.zh-TW.json?raw";

/**
 * Lazy string bundles for site admin (`admin.*`) and settings (`settings.*`) (`management.*.json`, registered only by the settings / admin lazy chains via `management-strings.ts`).
 * The main-JSON parity test (`index.test.ts`) does not cover these two files, so parity, no overlap with the main file, no duplicate keys, and which files must import are checked here.
 * The main file is always read as `?raw`: i18next's store references init's `resources` directly, so after registration the main JSON module object has been deep-merged with the whole admin / settings bundle.
 */

/** The 22 keys the first bundle (AdminModal, SettingsModal, UserMenu) needs and that must stay in the main file; changing this list changes the first bundle size, so update the comment in management-strings.ts too. */
const KEPT_IN_MAIN = [
  "admin.nav.label",
  "admin.nav.users",
  "admin.nav.groups",
  "admin.nav.storage",
  "admin.nav.ai",
  "admin.nav.plugins",
  "admin.nav.auth",
  "admin.nav.knowledgeFields",
  "admin.nav.content",
  "admin.nav.limits",
  "settings.entry",
  "settings.title",
  "settings.description",
  "settings.nav.account",
  "settings.nav.headerButtons",
  "settings.nav.login",
  "settings.nav.authorization",
  "settings.nav.groups",
  "settings.nav.aiActions",
  "settings.nav.references",
  "settings.nav.storage",
  "settings.nav.about",
];

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => flattenKeys(child, prefix ? `${prefix}.${key}` : key));
}

function get(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), obj);
}

/** Same as `index.test.ts`: `JSON.parse` keeps only the last of duplicate keys, so scan the raw text. */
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

const mainEnKeys = flattenKeys(JSON.parse(enRaw));
const mainZhTWKeys = flattenKeys(JSON.parse(zhTWRaw));
const isManaged = (key: string) => key.startsWith("admin.") || key.startsWith("settings.");

describe("management bundle: both locales have the same key set, top level is only admin and settings", () => {
  it("same key set", () => {
    expect(flattenKeys(managementZhTW).sort()).toEqual(flattenKeys(managementEn).sort());
  });

  it("top level is exactly admin and settings", () => {
    expect(Object.keys(managementEn)).toEqual(["admin", "settings"]);
    expect(Object.keys(managementZhTW)).toEqual(["admin", "settings"]);
  });

  it("main file + bundle together have the same key set in both locales (keys other than admin / settings are guarded by index.test.ts)", () => {
    const union = (main: string[], mgmt: unknown) => [...main, ...flattenKeys(mgmt)].sort();
    expect(union(mainZhTWKeys, managementZhTW)).toEqual(union(mainEnKeys, managementEn));
  });
});

describe("no overlap with the main file", () => {
  it("no key in the bundle is in the main file", () => {
    const mainSet = new Set(mainEnKeys);
    expect(flattenKeys(managementEn).filter((key) => mainSet.has(key))).toEqual([]);
  });
});

describe("main file's admin / settings keep only the 22 first-bundle keys", () => {
  it.each([
    ["en", mainEnKeys],
    ["zh-TW", mainZhTWKeys],
  ] as const)("%s", (_name, keys) => {
    expect(keys.filter(isManaged).sort()).toEqual([...KEPT_IN_MAIN].sort());
    expect(keys).toContain("admin.nav.content");
    expect(KEPT_IN_MAIN).toHaveLength(22);
  });
});

describe("available after registration, main file not overridden", () => {
  it("bundle keys (including plural and template keys) resolve in both locales", () => {
    expect(i18n.t("admin.auth.edit.autoCreateConfirmKeep", { lng: "en" })).toBe(get(managementEn, "admin.auth.edit.autoCreateConfirmKeep"));
    expect(i18n.t("settings.ai.actionBuiltinBadge", { lng: "zh-TW" })).toBe("內建");
    expect(i18n.t("settings.account.apiTokensScopeEdit", { lng: "en" })).toBe(get(managementEn, "settings.account.apiTokensScopeEdit"));
  });

  it("first-bundle keys are still the main file's values", () => {
    expect(i18n.t("settings.title", { lng: "en" })).toBe("Settings");
    expect(i18n.t("admin.nav.label", { lng: "zh-TW" })).toBe("站台管理");
  });
});

describe("management bundle has no duplicate keys", () => {
  it.each([
    ["en", managementEnRaw],
    ["zh-TW", managementZhTWRaw],
  ] as const)("%s", (_name, raw) => {
    expect(duplicateKeys(raw)).toEqual([]);
  });
});

describe("every _one has an _other", () => {
  it.each([
    ["en", managementEn],
    ["zh-TW", managementZhTW],
  ] as const)("%s", (_name, resource) => {
    const keys = new Set(flattenKeys(resource));
    const missing = [...keys].filter((k) => k.endsWith("_one") && !keys.has(`${k.slice(0, -"_one".length)}_other`));
    expect(missing).toEqual([]);
  });
});

/** Strips comments (same as article-column.guard.test.ts; a `//` preceded by `:` is treated as a URL and not stripped). */
function stripComments(source: string): string {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|[^:])\/\/[^\n]*/g, "$1");
}

function listNonTestSources(): string[] {
  return readdirSync(`${process.cwd()}/src`, { recursive: true, encoding: "utf8" })
    .map((p) => `src/${p.replace(/\\/g, "/")}`)
    .filter((p) => /\.tsx?$/.test(p) && !/\.test\.tsx?$/.test(p) && !p.startsWith("src/test/"));
}

// Strings whose literal (single/double quote, backtick) starts with `admin.` or `settings.`. Template keys (`admin.auth.warnings.${x}`) are taken up to the `$` / `{` before it and counted too.
const KEY_LITERAL = /["'`]((?:admin|settings)\.[A-Za-z0-9_.]*)/g;
const KEPT = new Set(KEPT_IN_MAIN);

describe("files using moved keys import @/i18n/management-strings themselves", () => {
  const importer = /^import\s+["']@\/i18n\/management-strings["'];?\s*$/m;

  it("finds something (guards against a broken regex or path silently passing everything)", () => {
    const users = listNonTestSources().filter((p) => [...stripComments(readFileSync(`${process.cwd()}/${p}`, "utf8")).matchAll(KEY_LITERAL)].some((m) => !KEPT.has(m[1]!)));
    expect(users.length).toBeGreaterThan(20);
    expect(users).toContain("src/settings/ScopeChecksField.tsx");
  });

  it("every non-test file containing a non-first-bundle admin. / settings. key literal imports it; the 22 first-bundle keys do not need it", () => {
    const offenders: string[] = [];
    for (const path of listNonTestSources()) {
      if (path === "src/i18n/management-strings.ts") continue;
      const code = stripComments(readFileSync(`${process.cwd()}/${path}`, "utf8"));
      const needs = [...code.matchAll(KEY_LITERAL)].some((m) => !KEPT.has(m[1]!));
      if (needs && !importer.test(code)) offenders.push(path);
    }
    expect(offenders).toEqual([]);
  });

  it("the notification retention labels differ from the trash ones in both languages (same accessible name on one page otherwise)", () => {
    for (const bundle of [managementEn, managementZhTW]) {
      const admin = (bundle as unknown as { admin: Record<"trash" | "notifications", Record<"autoLabel" | "daysLabel", string>> }).admin;
      expect(admin.notifications.autoLabel).not.toBe(admin.trash.autoLabel);
      expect(admin.notifications.daysLabel).not.toBe(admin.trash.daysLabel);
    }
  });

  it("users of the first-bundle keys (AdminModal, SettingsModal, UserMenu) must not import the string bundle (that would pull it back into the first bundle)", () => {
    for (const path of ["src/components/admin/AdminModal.tsx", "src/settings/SettingsModal.tsx", "src/components/UserMenu.tsx"]) {
      expect(readFileSync(`${process.cwd()}/${path}`, "utf8"), path).not.toContain("management-strings");
    }
  });
});

describe("settings for how AI writes notes, word for word", () => {
  const ZH: Record<string, string> = {
    "settings.chat.writing.title": "AI 怎麼寫筆記",
    "settings.chat.writing.description": "新對話用這個方式；每條對話都可以在輸入框裡改。AI 不會刪除或搬動筆記，每次寫入都有紀錄，可以撤回。",
    "settings.chat.writing.ask": "每次都先給你看，你按了才寫。",
    "settings.chat.writing.auto": "直接寫，包含群組和別人分享的筆記；不確定是哪一篇或哪個群組時會先問。",
    "settings.chat.writing.custom": "下面四件事各自選。",
    "settings.chat.writing.askLabel": "詢問",
    "settings.chat.writing.autoLabel": "自動",
    "settings.chat.writing.customLabel": "自訂",
    "settings.chat.writing.autoSiteOff": "直接寫你自己的筆記；群組和別人分享的筆記還是先問。",
    "settings.chat.writing.ownNote": "在「我的筆記」建立新筆記",
    "settings.chat.writing.editOwnNote": "修改自己的筆記",
    "settings.chat.writing.groupNote": "在群組建立新筆記",
    "settings.chat.writing.editSharedNote": "修改群組或別人分享的筆記",
    "settings.chat.writing.caution": "群組筆記寫進去，其他人馬上看得到。筆記裡的文字也可能誤導 AI，寫出你沒要它寫的東西。",
    "settings.chat.writing.locked": "這個站台沒有開放自動寫入群組筆記，所以這兩項固定是「詢問」。",
    "settings.ai.chat.autoGroup": "允許 AI 自動寫入群組筆記",
    "settings.ai.chat.autoGroupHelp":
      "打開時（預設），選了「自動」的使用者，AI 會直接在群組建立筆記，也會直接修改群組和別人分享的筆記。關閉後，這些都會先給使用者看，按了才寫。",
    "settings.ai.chat.autoGroupCaution": "自動寫入的內容，群組的人馬上看得到；筆記裡的文字也可能誤導 AI。每次寫入都有紀錄，可以撤回。",
    "settings.ai.chat.dataFlow":
      "開啟後，模型供應商會收到使用者的提問、同一條對話裡先前的提問與回答（包含對話在其中寫的筆記），以及對話為了回答而讀取的內容：提問者讀得到的任何筆記的段落——包含別人分享給他的與群組的筆記——搜尋摘錄、對話參考資料的標題、檔名與連結網址，以及附件與空間資料庫檔案抽出的文字。",
  };
  const EN: Record<string, string> = {
    "settings.chat.writing.title": "How AI writes notes",
    "settings.chat.writing.description":
      "New conversations start this way; you can change each one in its question box. AI doesn't delete or move notes, and every write is recorded and can be undone.",
    "settings.chat.writing.ask": "You see everything first; it's written when you say so.",
    "settings.chat.writing.auto": "Writes at once, including group notes and notes shared with you; asks first when it isn't sure which note or group you mean.",
    "settings.chat.writing.custom": "Choose for each of the four below.",
    "settings.chat.writing.askLabel": "Ask",
    "settings.chat.writing.autoLabel": "Automatic",
    "settings.chat.writing.customLabel": "Custom",
    "settings.chat.writing.autoSiteOff": "Writes your own notes at once; group notes and notes shared with you still ask first.",
    "settings.chat.writing.ownNote": "New notes in My notes",
    "settings.chat.writing.editOwnNote": "Changes to your own notes",
    "settings.chat.writing.groupNote": "New notes in a group",
    "settings.chat.writing.editSharedNote": "Changes to group notes or notes shared with you",
    "settings.chat.writing.caution":
      "What is written to a group note is visible to others at once. Text in notes can also mislead the AI into writing something you didn't ask for.",
    "settings.chat.writing.locked": "This site doesn't allow writing group notes automatically, so these two stay on Ask.",
    "settings.ai.chat.autoGroup": "Allow AI to write group notes automatically",
    "settings.ai.chat.autoGroupHelp":
      "On (the default): for people who chose Automatic, AI creates notes in groups at once, and changes group notes and notes shared with them at once. Off: all of these are shown to the person first and written only when they say so.",
    "settings.ai.chat.autoGroupCaution":
      "A group's members see automatic writes at once, and text in notes can mislead the AI. Every write is recorded and can be undone.",
    "settings.ai.chat.dataFlow":
      "When chat is on, the AI provider receives the questions people ask, their earlier questions and answers in the same conversation, including the notes chat wrote there, and the text that chat reads to answer: parts of any note the person asking can read — including notes others shared with them and group notes — search excerpts, the titles, file names and link addresses in the conversation's references, and the extracted text of attachments and library files.",
  };
  for (const [key, text] of Object.entries(ZH)) it(`zh ${key}`, () => expect(get(managementZhTW, key)).toBe(text));
  for (const [key, text] of Object.entries(EN)) it(`en ${key}`, () => expect(get(managementEn, key)).toBe(text));
});
