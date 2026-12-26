import { readdirSync, readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import "@/i18n/note-page-strings";
import enRaw from "./en.json?raw";
import zhTWRaw from "./zh-TW.json?raw";
import notePageEn from "./note-page.en.json";
import notePageZhTW from "./note-page.zh-TW.json";
import notePageEnRaw from "./note-page.en.json?raw";
import notePageZhTWRaw from "./note-page.zh-TW.json?raw";

/**
 * Lazy string bundle for UI reachable only through the note page chunk or the transfer dialog (`note-page-strings.ts`).
 * The main-JSON parity test (`index.test.ts`) does not cover these two files, so parity and placement are pinned here.
 */

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => flattenKeys(child, prefix ? `${prefix}.${key}` : key));
}

describe("note page bundle", () => {
  it("both locales have the same key set", () => {
    expect(flattenKeys(notePageZhTW).sort()).toEqual(flattenKeys(notePageEn).sort());
  });

  it("shares no key with the main JSON", () => {
    for (const [name, raw, pack] of [
      ["en", enRaw, notePageEn],
      ["zh-TW", zhTWRaw, notePageZhTW],
    ] as const) {
      const main = new Set(flattenKeys(JSON.parse(raw)));
      expect(flattenKeys(pack).filter((k) => main.has(k)), name).toEqual([]);
    }
  });

  it("resolves in both locales once the bundle is registered", () => {
    expect(i18n.getFixedT("en")("share.title")).toBe(notePageEn.share.title);
    expect(i18n.getFixedT("zh-TW")("share.title")).toBe(notePageZhTW.share.title);
  });
});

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

describe("note page bundle has no duplicate keys", () => {
  it.each([
    ["en", notePageEnRaw],
    ["zh-TW", notePageZhTWRaw],
  ] as const)("%s: no duplicate key within one object", (_name, raw) => {
    expect(duplicateKeys(raw)).toEqual([]);
  });
});

// Files that use a moved key and are reachable only through pages/NotePage.tsx (or the transfer dialog), which import the pack themselves.
const NOTE_PAGE_ONLY = new Set([
  "src/components/BacklinksSection.tsx",
  "src/components/ConnectionBadge.tsx",
  "src/components/CornerStack.tsx",
  "src/components/FilePanel.tsx",
  "src/components/LastEditedLabel.tsx",
  "src/components/LinkDialog.tsx",
  "src/components/NoteEditor.tsx",
  "src/components/NoteLocation.tsx",
  "src/components/NotePanelSwitch.tsx",
  "src/components/OutdatedClientBanner.tsx",
  "src/components/ShareDialog.tsx",
  "src/components/TitleInput.tsx",
  "src/components/ai/AiSession.tsx",
  "src/components/ai/SaveInstructionButton.tsx",
  "src/components/ai/SelectionAiBox.tsx",
  "src/components/ai/SelectionAiResult.tsx",
  "src/components/ai/use-ai-overlay-host.ts",
  "src/components/editor/CellImagePanel.tsx",
  "src/components/editor/ColumnDividers.tsx",
  "src/components/editor/KnotebookSideMenu.tsx",
  "src/components/editor/colors/CustomColorPanel.tsx",
  "src/components/presence/PresenceAvatars.tsx",
  "src/components/share/GroupTransferDialog.tsx",
  "src/components/slash-menu.tsx",
  "src/components/tags/NoteTagRow.tsx",
  "src/components/tags/TagCombobox.tsx",
  "src/components/versions/ComparePicker.tsx",
  "src/components/versions/KindFilter.tsx",
  "src/components/versions/PreviewBanner.tsx",
  "src/components/versions/VersionPreview.tsx",
  "src/components/versions/VersionsDialogs.tsx",
  "src/components/versions/VersionsLazyBoundary.tsx",
  "src/components/versions/VersionsPanel.tsx",
  "src/components/versions/VersionsSheet.tsx",
  "src/components/versions/use-apply-flow.ts",
  "src/components/versions/version-labels.ts",
  "src/components/wikilink/menu.ts",
  "src/pages/note-view/NoteView.tsx",
]);

function listNonTestSources(): string[] {
  return readdirSync(`${process.cwd()}/src`, { recursive: true, encoding: "utf8" })
    .map((p) => `src/${p.replace(/\\/g, "/")}`)
    .filter((p) => /\.tsx?$/.test(p) && !/\.test\.tsx?$/.test(p) && !p.startsWith("src/test/"));
}

describe("files using moved keys are only reachable through the note page, or import the pack themselves", () => {
  const movedKeys = flattenKeys(notePageEn);
  const usesMovedKey = (code: string) => movedKeys.some((k) => ['"', "'", "`"].some((q) => code.includes(`${q}${k}${q}`)));
  const importer = /^import\s+["']@\/i18n\/note-page-strings["'];?\s*$/m;

  it("finds the current users (guards against a broken scan silently passing everything)", () => {
    const users = listNonTestSources().filter((p) => usesMovedKey(readFileSync(`${process.cwd()}/${p}`, "utf8")));
    expect(users.length).toBeGreaterThan(20);
    expect([...NOTE_PAGE_ONLY].filter((p) => !users.includes(p)), "stale allowlist entries").toEqual([]);
  });

  it("no other non-test file contains a moved key literal unless it imports the pack", () => {
    const offenders = listNonTestSources().filter((p) => {
      if (p === "src/i18n/note-page-strings.ts" || NOTE_PAGE_ONLY.has(p)) return false;
      const code = readFileSync(`${process.cwd()}/${p}`, "utf8");
      return usesMovedKey(code) && !importer.test(code);
    });
    expect(
      offenders,
      "These files use a key that lives in note-page.*.json, which is registered only when the note page chunk loads. Either import @/i18n/note-page-strings in the file, or move the key back to en.json / zh-TW.json if it is used outside the note page.",
    ).toEqual([]);
  });
});
