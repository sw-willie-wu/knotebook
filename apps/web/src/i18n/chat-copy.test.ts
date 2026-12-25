import { describe, expect, it } from "vitest";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import enRaw from "./en.json?raw";
import zhTWRaw from "./zh-TW.json?raw";
import chatEn from "./chat.en.json";
import chatZhTW from "./chat.zh-TW.json";
import chatEnRaw from "./chat.en.json?raw";
import chatZhTWRaw from "./chat.zh-TW.json?raw";

function flattenKeys(value: unknown, prefix = ""): string[] {
  if (typeof value !== "object" || value === null) return [prefix];
  return Object.entries(value).flatMap(([key, child]) => flattenKeys(child, prefix ? `${prefix}.${key}` : key));
}

function get(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), obj);
}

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

// Chinese has one plural form, so English `_one` keys have no counterpart.
const withoutOne = (keys: string[]) => keys.filter((k) => !k.endsWith("_one"));

describe("chat bundle: both locales have the same keys, top level is only chat", () => {
  it("same key set", () => {
    expect(flattenKeys(chatZhTW).sort()).toEqual(withoutOne(flattenKeys(chatEn)).sort());
  });

  it("exactly one top-level key, chat", () => {
    expect(Object.keys(chatEn)).toEqual(["chat"]);
    expect(Object.keys(chatZhTW)).toEqual(["chat"]);
  });

  it.each([
    ["en", chatEnRaw],
    ["zh-TW", chatZhTWRaw],
  ] as const)("%s has no duplicate keys", (_name, raw) => {
    expect(duplicateKeys(raw)).toEqual([]);
  });

  it("each string uses the same interpolation variables in both locales", () => {
    const vars = (s: unknown) => [...String(s).matchAll(/{{(\w+)}}/g)].map((m) => m[1]).sort();
    const zhKeys = new Set(flattenKeys(chatZhTW));
    for (const key of flattenKeys(chatEn)) {
      const zhKey = key.endsWith("_one") ? `${key.slice(0, -"_one".length)}_other` : key;
      if (!zhKeys.has(zhKey)) continue;
      expect([key, vars(get(chatZhTW, zhKey))]).toEqual([key, vars(get(chatEn, key))]);
    }
  });

  it("every English _one has an _other", () => {
    const keys = new Set(flattenKeys(chatEn));
    expect([...keys].filter((k) => k.endsWith("_one") && !keys.has(`${k.slice(0, -"_one".length)}_other`))).toEqual([]);
  });
});

// Read the raw text: deep-merge addResourceBundle merges chat into the main JSON object from i18n init.
describe("main JSON carries only the sidebar tab label", () => {
  it.each([
    ["en", enRaw, "Chat"],
    ["zh-TW", zhTWRaw, "對話"],
  ] as const)("%s", (_name, raw, label) => {
    const main = JSON.parse(raw) as Record<string, unknown>;
    expect(Object.keys(main)).not.toContain("chat");
    expect(raw).not.toContain("pasteRulesHint");
    expect(get(main, "sidebar.chat")).toBe(label);
  });

  // The note page chunk and the entry may not carry a "chat.<group>.<key>" literal, so their label lives outside chat.
  it.each([
    ["en", enRaw, "Chat"],
    ["zh-TW", zhTWRaw, "對話"],
  ] as const)("%s has the note page's chat label under note.menu", (_name, raw, label) => {
    expect(get(JSON.parse(raw), "note.menu.chat")).toBe(label);
  });
});

describe("sentences that name a title", () => {
  it.each([
    ["en", chatEn],
    ["zh-TW", chatZhTW],
  ] as const)("%s: each has exactly one title slot", (_name, bundle) => {
    for (const key of ["chat.panel.added", "chat.input.busyIn"]) {
      expect([key, String(get(bundle, key)).match(/{{\w+}}/g)]).toEqual([key, ["{{title}}"]]);
    }
  });
});

describe("chat copy written in the design, word for word", () => {
  const ZH: Record<string, string> = {
    "chat.sidebar.newChat": "新對話",
    "chat.sidebar.untitled": "新對話",
    "chat.sidebar.empty": "還沒有對話。按上方的新對話，或在筆記旁的對話按鈕開一條。",
    "chat.page.notFound": "找不到這條對話",
    "chat.page.off": "這個站台沒有開啟 AI 對話",
    "chat.page.referencesToggle": "參考資料（{{count}}）",
    "chat.page.empty": "問我任何你讀得到的筆記，或先在參考資料加入要我整理的筆記。回答附出處連結；我不會修改任何筆記。",
    "chat.input.stop": "停止",
    "chat.reason.no_model": "這個站台還沒設定 AI 模型，請洽站台管理員。",
    "chat.reason.anthropic_only": "對話功能目前只支援 OpenAI 相容的模型服務，這個站台設定的模型不是這一類，請洽站台管理員。",
    "chat.reason.not_checked": "這個站台的模型還沒通過對話能力檢查，請洽站台管理員。",
    "chat.reason.reading_unavailable": "這個站台的伺服器沒有開啟筆記編輯服務，對話讀不到筆記，請洽站台管理員。",
    "chat.step.conversationReferences": "讀取這條對話的參考資料：{{parts}}。",
    "chat.step.references": "讀取〈{{title}}〉的參考資料：{{parts}}。",
    "chat.step.part.notes_other": "筆記 {{count}} 篇",
    "chat.step.part.files_other": "檔案 {{count}} 個",
    "chat.step.part.links_other": "連結 {{count}} 個，只有網址與標題",
    "chat.step.part.inaccessible_other": "{{count}} 項你無法存取",
    "chat.step.partSeparator": "；",
    "chat.step.more": "後面還有。",
    "chat.step.search_other": "搜尋「{{query}}」— {{count}} 篇",
    "chat.step.list_other": "列出筆記 — {{count}} 篇",
    "chat.step.outline": "讀取〈{{title}}〉的大綱",
    "chat.step.section": "讀取〈{{title}}〉的一段",
    "chat.step.sections_other": "讀取〈{{title}}〉的 {{count}} 段",
    "chat.step.attachment": "讀取〈{{title}}〉的附件「{{fileName}}」",
    "chat.step.attachmentUnreadable.pending": "附件「{{fileName}}」的內文無法讀取（尚未抽取）",
    "chat.step.attachmentUnreadable.unsupported": "附件「{{fileName}}」的內文無法讀取（不支援）",
    "chat.step.attachmentUnreadable.failed": "附件「{{fileName}}」的內文無法讀取（抽取失敗）",
    "chat.step.referenceFile": "讀取〈{{title}}〉參考的檔案「{{fileName}}」",
    "chat.step.conversationFile": "讀取這條對話參考資料裡的檔案「{{fileName}}」",
    "chat.step.fileUnreadable.pending": "檔案「{{fileName}}」的內文無法讀取（尚未抽取）",
    "chat.step.fileUnreadable.unsupported": "檔案「{{fileName}}」的內文無法讀取（不支援）",
    "chat.step.fileUnreadable.failed": "檔案「{{fileName}}」的內文無法讀取（抽取失敗）",
    "chat.step.failed.not_found": "找不到或無權讀取的筆記或檔案，或站台不讀取內文的檔案類型",
    "chat.step.failed.too_many_requests": "讀取太頻繁",
    "chat.step.failed.budget_exhausted": "本題的讀取額度已用完",
    "chat.step.failed.internal": "讀取時站台出了問題，這一步沒有讀到內容；助理會繼續回答。",
    "chat.step.failed.request": "助理這一步的讀取要求無法執行。",
    "chat.answer.label": "AI 產生，可能有誤",
    "chat.answer.read": "這次讀了",
    "chat.answer.unavailableSources_other": "另有 {{count}} 篇目前無法存取的筆記",
    "chat.answer.done": "回答完成",
    "chat.answer.stopped": "已停止",
    "chat.answer.error": "錯誤",
    "chat.copy.button": "複製",
    "chat.copy.pasteRulesHint": "貼進筆記時，Markdown 會照編輯器的貼上規則轉換，其中的圖片與連結也會變成真的圖片與連結。",
    "chat.end.step_limit": "這題查了太多步，先停在這裡。可以把問題問得更具體。",
    "chat.end.empty_answer": "模型沒有給出回答，請再問一次。",
    "chat.end.time_limit": "回答花太久，已停止。",
    "chat.end.idle_timeout": "模型服務太久沒有回應，已停止。",
    "chat.end.answer_limit": "回答太長，只顯示前面一段。",
    "chat.end.upstream_length": "模型服務在回答途中截斷了。",
    "chat.end.upstream_length_empty": "模型服務在寫出回答之前就停了，可能是思考用掉了全部的輸出空間。可以把問題問得更具體，或少放幾篇參考資料。",
    "chat.end.upstream_error": "呼叫模型服務失敗。",
    "chat.end.save_failed": "回答沒能儲存，重新整理後不會出現。",
    "chat.errors.providerUnavailable": "AI 服務目前無法使用，請洽站台管理員。",
    "chat.references.filesNote": "在這裡上傳的檔案會存進你個人的空間資料庫。每次提問時，模型供應商會收到每個檔案的名稱、類型與大小，以及對話讀取的檔案抽出的文字。",
    "chat.references.linksNote": "對話不會打開連結，只知道網址與標題。每次提問時，模型供應商會收到這些網址與標題。在這裡新增的連結會存進你個人的空間資料庫。",
    "chat.errors.rateLimited": "對話用量暫時到上限，請稍後再問。",
    "chat.panel.empty": "這篇還沒有和你的對話關聯。開一條新對話，這篇會自動加進它的參考資料。",
    "chat.panel.added": "已把〈{{title}}〉加進這條對話的參考資料。",
    "chat.panel.notInReferences": "這篇不在這條對話的參考資料裡。",
    "chat.panel.addToReferences": "加入參考資料",
    "chat.panel.openAsPage": "以頁面開啟",
    "chat.panel.backToList": "回到清單",
  };
  const EN: Record<string, string> = {
    "chat.page.empty":
      "Ask about any note you can read, or first add the notes you want organised to References. Answers link to their sources; I don't change any note.",
    "chat.reason.no_model": "AI isn't set up on this site. Ask the site admin.",
    "chat.reason.anthropic_only": "Chat works only with an OpenAI-compatible model service, and this site's models aren't one. Ask the site admin.",
    "chat.reason.not_checked": "None of this site's models has passed the chat check. Ask the site admin.",
    "chat.reason.reading_unavailable": "This site's server runs without the note editing service, so chat can't read notes. Ask the site admin.",
    "chat.step.references": "Read the references of ‹{{title}}›: {{parts}}.",
    "chat.step.part.notes_other": "{{count}} notes",
    "chat.step.part.files_other": "{{count}} files",
    "chat.step.part.links_other": "{{count}} links, address and title only",
    "chat.step.part.inaccessible_other": "{{count}} items you can't access",
    "chat.step.partSeparator": "; ",
    "chat.step.more": " More follow.",
    "chat.step.failed.internal": "Something went wrong on the site while reading. Nothing was read in this step; the assistant will carry on answering.",
    "chat.step.failed.request": "The assistant's request in this step couldn't be carried out.",
    "chat.references.linksNote":
      "Chat doesn't open links; it only knows their address and title. The AI provider receives these addresses and titles with each question. Links you add here are saved in your personal space's library.",
    "chat.references.filesNote":
      "Files you upload here are saved in your personal space's library. With each question, the AI provider receives each file's name, type and size, and the text extracted from any file chat reads.",
    "chat.end.empty_answer": "The model didn't give an answer. Try asking again.",
  };
  for (const [key, text] of Object.entries(ZH)) it(`zh ${key}`, () => expect(get(chatZhTW, key)).toBe(text));
  for (const [key, text] of Object.entries(EN)) it(`en ${key}`, () => expect(get(chatEn, key)).toBe(text));
});

describe("available after registration", () => {
  it("plural forms resolve in both locales", () => {
    expect(i18n.t("chat.step.part.notes", { count: 1, lng: "en" })).toBe("1 note");
    expect(i18n.t("chat.step.part.notes", { count: 3, lng: "en" })).toBe("3 notes");
    expect(i18n.t("chat.step.part.notes", { count: 1, lng: "zh-TW" })).toBe("筆記 1 篇");
    expect(i18n.t("chat.step.part.files", { count: 1, lng: "en" })).toBe("1 file");
    expect(i18n.t("chat.step.part.files", { count: 1, lng: "zh-TW" })).toBe("檔案 1 個");
    expect(i18n.t("chat.answer.unavailableSources", { count: 2, lng: "zh-TW" })).toBe("另有 2 篇目前無法存取的筆記");
  });

  it("the over-the-limit count reads right at one and at many", () => {
    expect(i18n.t("chat.input.over", { count: 1, lng: "en" })).toBe("1 character over the limit");
    expect(i18n.t("chat.input.over", { count: 2, lng: "en" })).toBe("2 characters over the limit");
    expect(i18n.t("chat.input.over", { count: 1, lng: "zh-TW" })).toBe("超過上限 1 字");
  });

  it("the example questions are a list of three", () => {
    expect(i18n.t("chat.page.examples", { returnObjects: true, lng: "en" })).toHaveLength(3);
    expect(i18n.t("chat.page.examples.2", { lng: "zh-TW" })).toBe("比較參考資料裡兩篇筆記的差異。");
  });

  it("a key only in the chat bundle resolves after registration", () => {
    expect(i18n.t("chat.copy.pasteRulesHint", { lng: "en" })).toBe(
      "When you paste into a note, the Markdown is converted by the editor's paste rules, so images and links in it become real images and links.",
    );
  });
});
