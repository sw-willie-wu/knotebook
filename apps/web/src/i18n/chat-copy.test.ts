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

  it.each([
    ["en", chatEn],
    ["zh-TW", chatZhTW],
  ] as const)("%s: the sentence that names several conversations has exactly one titles slot", (_name, bundle) => {
    expect(String(get(bundle, "chat.input.atLimit")).match(/{{\w+}}/g)).toEqual(["{{titles}}"]);
  });
});

describe("chat copy written in the design, word for word", () => {
  const ZH: Record<string, string> = {
    "chat.sidebar.newChat": "新對話",
    "chat.sidebar.untitled": "新對話",
    "chat.sidebar.empty": "還沒有對話。按上方的新對話，或在筆記旁的對話按鈕開一條。",
    "chat.sidebar.unread": "有新回答",
    "chat.usage.name": "上下文用量",
    "chat.usage.label": "上下文用量 {{percent}}%",
    "chat.usage.title": "上下文用量 {{percent}}%（點開看明細）",
    "chat.usage.total": "合計 {{percent}}%",
    "chat.usage.totalAbout": "合計約 {{percent}}%",
    "chat.usage.chars": "{{used}}／{{limit}} 字",
    "chat.usage.tokens": "{{used}}／{{limit}} token",
    "chat.usage.sent": "上一題最後送給 AI 的量。",
    "chat.usage.estimated": "合計由模型回報，各項為估算。",
    "chat.usage.unreported": "模型沒有回報用量，合計與各項都是估算。",
    "chat.usage.afterCondensing": "整理後的估算，下一題回答後會更新。",
    "chat.usage.part.fixed": "固定指示",
    "chat.usage.part.memory": "對話記憶",
    "chat.usage.part.question": "這題的問題",
    "chat.usage.part.read": "讀到的內容",
    "chat.usage.hasSummary": "含摘要",
    "chat.usage.partChars": "{{value}} 字",
    "chat.usage.partTokens": "約 {{value}}",
    "chat.condense.button": "立即整理",
    "chat.condense.answering": "AI 回答中，答完才能整理。",
    "chat.condense.single": "只有一組問答，沒有可整理的。",
    "chat.condense.done": "較早的對話都整理過了。",
    "chat.condense.working": "正在整理較早的對話…",
    "chat.condense.failed": "這次沒整理成功，對話沒有變動。",
    "chat.condense.silent": "模型服務已 {{time}}沒有回應，太久會停止整理。",
    "chat.condense.silentBrief": "模型服務沒有回應，太久會停止整理。",
    "chat.summary.divider": "以上已整理成摘要，AI 只記得重點",
    "chat.summary.sources": "出處：",
    "chat.summary.sourceSeparator": "、",
    "chat.summary.skipped_other": "最早的 {{count}} 則太長，沒有整理進去。",
    "chat.summary.omitted_other": "較早的 {{count}} 則沒有帶給 AI",
    "chat.searchCut.line": "{{kinds}}沒有全部搜完，答案可能不完整。",
    "chat.searchCut.note": "筆記",
    "chat.searchCut.attachment": "筆記附件",
    "chat.searchCut.library": "參考資料",
    "chat.readCut.label": "可能沒讀完",
    "chat.readCut.room": "這題能讀的量已到上限，有些沒有讀到。可以另外問沒讀到的部分。",
    "chat.readCut.calls": "這題的讀取次數或步數用完了，有些沒有讀到。可以另外問沒讀到的部分。",
    "chat.readCut.time": "這題的時間快到了，AI 先停止讀取並回答，可能有些沒有讀到。可以另外問沒讀到的部分。",
    "chat.readCut.timeUnanswered": "這題的時間快到了，AI 停止讀取，但沒有寫出回答；可能有些沒有讀到。可以縮小範圍再問。",
    "chat.page.notFound": "找不到這條對話",
    "chat.page.off": "這個站台沒有開啟 AI 對話",
    "chat.page.referencesToggle": "參考資料（{{count}}）",
    "chat.page.empty": "問我任何你讀得到的筆記，或先在參考資料加入要我整理的筆記。回答附出處連結；你要求時我可以寫成新筆記或修改現有的筆記，寫入方式依輸入框的設定。",
    "chat.input.stop": "停止",
    "chat.progress.waiting": "等待模型回應…",
    "chat.progress.thinking": "思考中…",
    "chat.progress.reading": "查找筆記與檔案中…",
    "chat.progress.writing": "撰寫回答中…",
    "chat.input.atLimit": "{{titles}}還在回答，請等其中一條結束或到那裡停止。",
    "chat.input.titleInList": "〈{{title}}〉",
    "chat.unavailable.title": "目前無法使用對話",
    "chat.unavailable.button": "{{label}}（目前無法使用對話）",
    "chat.unavailable.withReason": "目前無法使用對話。{{reason}}",
    "chat.reason.no_model": "這個站台還沒設定 AI 模型，請洽站台管理員。",
    "chat.reason.anthropic_only": "對話功能目前只支援 OpenAI 相容的模型服務，這個站台設定的模型不是這一類，請洽站台管理員。",
    "chat.reason.not_checked": "這個站台的模型還沒通過對話能力檢查，請洽站台管理員。",
    "chat.reason.reading_unavailable": "這個站台的伺服器沒有開啟筆記編輯服務，對話讀不到筆記，請洽站台管理員。",
    "chat.step.record_other": "查找了 {{count}} 次",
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
    "chat.step.conversationFile": "讀取檔案「{{fileName}}」",
    "chat.step.fileUnreadable.pending": "檔案「{{fileName}}」的內文無法讀取（尚未抽取）",
    "chat.step.fileUnreadable.unsupported": "檔案「{{fileName}}」的內文無法讀取（不支援）",
    "chat.step.fileUnreadable.failed": "檔案「{{fileName}}」的內文無法讀取（抽取失敗）",
    "chat.step.failed.not_found": "找不到或無權讀取的筆記或檔案，或站台不讀取內文的檔案類型",
    "chat.step.failed.too_many_requests": "讀取太頻繁",
    "chat.step.failed.budget_exhausted": "本題的讀取額度已用完",
    "chat.step.failed.internal": "讀取時站台出了問題，這一步沒有讀到內容；助理會繼續回答。",
    "chat.step.failed.request": "助理這一步的讀取要求無法執行。",
    "chat.answer.label": "AI 可能會出錯，重要內容請再確認",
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
    "chat.errors.rateLimited": "AI 對話次數暫時到上限，請稍後再試。",
    "chat.panel.empty": "這篇還沒有和你的對話關聯。開一條新對話，這篇會自動加進它的參考資料。",
    "chat.panel.added": "已把〈{{title}}〉加進這條對話的參考資料。",
    "chat.panel.notInReferences": "這篇不在這條對話的參考資料裡。",
    "chat.panel.addToReferences": "加入參考資料",
    "chat.panel.openAsPage": "以頁面開啟",
    "chat.panel.backToList": "回到清單",
    "chat.scope.all": "所有筆記",
    "chat.scope.references": "只查參考資料",
    "chat.scope.label": "查找範圍：{{scope}}",
    "chat.scope.allHint": "回答會查你讀得到的所有筆記。點一下改成只查這條對話的參考資料。",
    "chat.scope.referencesHint": "回答只查這條對話的參考資料。點一下改成查所有筆記。",
    "chat.scope.nowReferences": "從下一題開始，只查這條對話的參考資料。",
    "chat.scope.nowAll": "從下一題開始，會查你讀得到的所有筆記。",
    "chat.scope.failed": "無法變更查找範圍，請再試一次。",
    "chat.scope.empty": "這條對話還沒有可讀的參考資料。你仍然可以提問，回答會依模型本身的知識。",
    "chat.scope.useAll": "改查所有筆記",
    "chat.scope.home": "新對話只查它的參考資料。",
    "chat.answer.withoutReferences": "提問時沒有可讀的參考資料，所以沒有讀任何筆記或檔案；這是依模型本身的知識回答的。",
    "chat.page.emptyReferencesOnly": "問我這條對話參考資料裡的筆記與檔案。回答附出處連結；你要求時我可以寫成新筆記或修改現有的筆記，寫入方式依輸入框的設定。",
    "chat.page.cornerToggle": "面板按鈕",
    "chat.step.failed.out_of_scope": "不在這條對話參考資料裡的筆記或檔案",
  };
  const EN: Record<string, string> = {
    "chat.sidebar.unread": "New answer",
    "chat.input.atLimit": "{{titles}} are still being answered. Wait for one to finish, or stop one there.",
    "chat.input.titleInList": "‹{{title}}›",
    "chat.page.empty":
      "Ask about any note you can read, or first add the notes you want organised to References. Answers link to their sources; when you ask, I can write a new note or change existing ones; the setting in the question box decides how.",
    "chat.unavailable.title": "Chat isn't available right now",
    "chat.unavailable.button": "{{label}} (chat isn't available right now)",
    "chat.unavailable.withReason": "Chat isn't available right now. {{reason}}",
    "chat.reason.no_model": "AI isn't set up on this site. Ask the site admin.",
    "chat.reason.anthropic_only": "Chat works only with an OpenAI-compatible model service, and this site's models aren't one. Ask the site admin.",
    "chat.reason.not_checked": "None of this site's models has passed the chat check. Ask the site admin.",
    "chat.reason.reading_unavailable": "This site's server runs without the note editing service, so chat can't read notes. Ask the site admin.",
    "chat.step.record_one": "Looked things up {{count}} time",
    "chat.step.record_other": "Looked things up {{count}} times",
    "chat.step.references": "Read the references of ‹{{title}}›: {{parts}}.",
    "chat.step.part.notes_other": "{{count}} notes",
    "chat.step.part.files_other": "{{count}} files",
    "chat.step.part.links_other": "{{count}} links, address and title only",
    "chat.step.part.inaccessible_other": "{{count}} items you can't access",
    "chat.step.partSeparator": "; ",
    "chat.step.more": " More follow.",
    "chat.step.failed.internal": "Something went wrong on the site while reading. Nothing was read in this step; the assistant will carry on answering.",
    "chat.step.failed.request": "The assistant's request in this step couldn't be carried out.",
    "chat.end.empty_answer": "The model didn't give an answer. Try asking again.",
    "chat.scope.all": "All notes",
    "chat.scope.references": "References only",
    "chat.scope.label": "Looking in: {{scope}}",
    "chat.scope.allHint": "Answers look in every note you can read. Click to look only in this conversation's references.",
    "chat.scope.referencesHint": "Answers look only in this conversation's references. Click to look in all notes.",
    "chat.scope.nowReferences": "From the next question, answers look only in this conversation's references.",
    "chat.scope.nowAll": "From the next question, answers look in every note you can read.",
    "chat.scope.failed": "Couldn't change where this conversation looks. Try again.",
    "chat.scope.empty": "This conversation has no references to read yet. You can still ask: answers then come from the model's own knowledge.",
    "chat.scope.useAll": "Look in all notes",
    "chat.scope.home": "The new conversation looks only in its references.",
    "chat.answer.withoutReferences":
      "There were no references to read, so no note or file was read for this answer. It comes from the model's own knowledge.",
    "chat.page.emptyReferencesOnly":
      "Ask about the notes and files in this conversation's references. Answers link to their sources; when you ask, I can write a new note or change existing ones; the setting in the question box decides how.",
    "chat.page.cornerToggle": "Panel buttons",
    "chat.step.failed.out_of_scope": "A note or file that isn't in this conversation's references",
  };
  for (const [key, text] of Object.entries(ZH)) it(`zh ${key}`, () => expect(get(chatZhTW, key)).toBe(text));
  for (const [key, text] of Object.entries(EN)) it(`en ${key}`, () => expect(get(chatEn, key)).toBe(text));
});

describe("writing notes copy, word for word", () => {
  const ZH: Record<string, string> = {
    "chat.write.label": "寫筆記的方式：{{mode}}",
    "chat.write.menuTitle": "這條對話怎麼寫筆記",
    "chat.write.ask": "詢問",
    "chat.write.askHint": "先給你看，你按了才寫",
    "chat.write.auto": "自動",
    "chat.write.autoHint": "直接寫；要改的筆記或要放進的群組不是你指明的，就先問；第一次在群組建立也先問",
    "chat.write.autoHintSiteOff": "直接寫；群組和別人分享的筆記還是先問",
    "chat.write.custom": "自訂",
    "chat.write.customHint": "照「設定 → 對話」裡你選的",
    "chat.write.siteOff": "這個站台沒有開放自動寫入群組和別人分享的筆記。",
    "chat.write.openSettings": "到設定改「自訂」的內容",
    "chat.write.failed": "無法變更寫筆記的方式，請再試一次。",
    "chat.progress.drafting": "撰寫筆記中…",
    "chat.progress.preparing": "準備筆記中…",
    "chat.progress.creating": "正在建立筆記〈{{title}}〉…",
    "chat.note.draft": "筆記草稿",
    "chat.note.notYet": "還沒建立",
    "chat.note.title": "標題",
    "chat.note.place": "位置",
    "chat.note.mine": "我的筆記",
    "chat.note.groupPlace": "{{name}}（群組）",
    "chat.note.groupWarning_other": "建立後，群組的 {{count}} 位成員馬上看得到。",
    "chat.note.groupSees_other": "{{count}} 位成員看得到",
    "chat.note.showAll": "看全文",
    "chat.note.sources": "整理自 {{titles}}",
    "chat.note.sourcesElsewhere_other": "有 {{count}} 篇不在這個群組，不會寫在筆記裡。",
    "chat.note.fileRead.page_other": "{{file}}：讀了 {{read}}／{{count}} 頁",
    "chat.note.fileRead.slide_other": "{{file}}：讀了 {{read}}／{{count}} 張投影片",
    "chat.note.fileRead.sheet_other": "{{file}}：讀了 {{read}}／{{count}} 個工作表",
    "chat.note.fileRead.section_other": "{{file}}：讀了 {{read}}／{{count}} 個段落",
    "chat.note.fileRead.partly_other": "另有 {{count}} 個部分沒有讀完",
    "chat.note.fileRead.noText_other": "{{count}} 個部分辨識不出文字",
    "chat.note.fileRead.cut": "站台只有這個檔案前面一部分的文字",
    "chat.note.leftOut_other": "有 {{count}} 個外部圖片或影音沒有放進來。",
    "chat.note.create": "建立筆記",
    "chat.note.drop": "取消",
    "chat.note.created": "已建立〈{{title}}〉",
    "chat.note.automatic": "自動建立",
    "chat.note.open": "開啟",
    "chat.note.trash": "移到垃圾桶",
    "chat.note.undoTrash": "復原",
    "chat.note.trashed": "〈{{title}}〉在垃圾桶裡",
    "chat.note.gone": "這篇筆記現在打不開。",
    "chat.note.dropped": "草稿沒有建立。",
    "chat.note.again": "再看一次",
    "chat.note.busy": "伺服器忙碌中，請稍後再試。",
    "chat.note.error.folder_not_found": "那個資料夾已不存在，請選其他位置。",
    "chat.note.error.group_not_found": "那個群組已不存在，請選其他位置。",
    "chat.note.error.forbidden": "你不能在那裡建立筆記，請選其他位置。",
    "chat.note.error.too_many_requests": "短時間內建立太多筆記，請一分鐘後再試。",
    "chat.note.error.failed": "無法建立筆記，請再試一次。",
    "chat.note.reason.group_unknown": "看不出是哪個群組：沒有群組叫這個名字，或不只一個。請選位置。",
    "chat.note.reason.group_no_create": "你在那個群組的角色不能建立筆記，請選其他位置。",
    "chat.note.reason.site_off": "這個站台寫入群組筆記前一律先詢問。",
    "chat.note.reason.group_not_named": "你的問題裡沒有提到這個群組的名字，所以先給你看。",
    "chat.note.reason.group_first": "要放進這個群組嗎？這是第一次由 AI 對話寫進這裡，所以先問你。按下「建立筆記」之後，自動模式就會直接寫進這個群組。",
    "chat.note.reason.limit": "這個小時自動建立的筆記已到上限，所以先給你看。",
    "chat.note.reason.failed": "自動建立沒有成功，可以在這裡再試一次。",
    "chat.save.button": "存成筆記",
    "chat.save.saved": "已存成筆記",
    "chat.save.format": "這則回答有筆記放不下的格式，請改用複製。",
  };
  const EN: Record<string, string> = {
    "chat.write.label": "Writing notes: {{mode}}",
    "chat.write.menuTitle": "How this conversation writes notes",
    "chat.write.ask": "Ask",
    "chat.write.askHint": "You see it first; it's written when you say so",
    "chat.write.auto": "Automatic",
    "chat.write.autoHint": "Writes at once; asks first for a note or group you didn't point to, and for your first new note in a group.",
    "chat.write.autoHintSiteOff": "Writes at once; group and shared notes still ask first",
    "chat.write.custom": "Custom",
    "chat.write.customHint": "As you chose in Settings → Chat",
    "chat.write.siteOff": "This site doesn't let AI write to group or shared notes on its own.",
    "chat.write.openSettings": "Change what Custom does in Settings",
    "chat.write.failed": "Couldn't change how notes are written. Try again.",
    "chat.progress.drafting": "Writing the note…",
    "chat.progress.preparing": "Preparing the note…",
    "chat.progress.creating": "Creating ‹{{title}}›…",
    "chat.note.draft": "Note draft",
    "chat.note.notYet": "Not created yet",
    "chat.note.title": "Title",
    "chat.note.place": "Location",
    "chat.note.mine": "My notes",
    "chat.note.groupPlace": "{{name}} (group)",
    "chat.note.groupWarning_one": "The group's {{count}} member can see it as soon as it's created.",
    "chat.note.groupWarning_other": "The group's {{count}} members can see it as soon as it's created.",
    "chat.note.groupSees_one": "{{count}} member can see it",
    "chat.note.groupSees_other": "{{count}} members can see it",
    "chat.note.showAll": "Show all",
    "chat.note.sources": "Made from {{titles}}",
    "chat.note.sourcesElsewhere_one": "{{count}} note from outside this group won't be named in the note.",
    "chat.note.sourcesElsewhere_other": "{{count}} notes from outside this group won't be named in the note.",
    "chat.note.fileRead.page_one": "{{file}}: read {{read}} of {{count}} page",
    "chat.note.fileRead.page_other": "{{file}}: read {{read}} of {{count}} pages",
    "chat.note.fileRead.slide_one": "{{file}}: read {{read}} of {{count}} slide",
    "chat.note.fileRead.slide_other": "{{file}}: read {{read}} of {{count}} slides",
    "chat.note.fileRead.sheet_one": "{{file}}: read {{read}} of {{count}} sheet",
    "chat.note.fileRead.sheet_other": "{{file}}: read {{read}} of {{count}} sheets",
    "chat.note.fileRead.section_one": "{{file}}: read {{read}} of {{count}} section",
    "chat.note.fileRead.section_other": "{{file}}: read {{read}} of {{count}} sections",
    "chat.note.fileRead.partly_one": "{{count}} more begun but not finished",
    "chat.note.fileRead.partly_other": "{{count}} more begun but not finished",
    "chat.note.fileRead.noText_one": "no text could be recognized in {{count}}",
    "chat.note.fileRead.noText_other": "no text could be recognized in {{count}}",
    "chat.note.fileRead.cut": "this site has the text of only the beginning of the file",
    "chat.note.leftOut_one": "{{count}} outside image or media file was left out.",
    "chat.note.leftOut_other": "{{count}} outside images or media files were left out.",
    "chat.note.create": "Create note",
    "chat.note.drop": "Cancel",
    "chat.note.created": "Created ‹{{title}}›",
    "chat.note.automatic": "Created automatically",
    "chat.note.open": "Open",
    "chat.note.trash": "Move to trash",
    "chat.note.undoTrash": "Undo",
    "chat.note.trashed": "‹{{title}}› is in the trash",
    "chat.note.gone": "This note can't be opened now.",
    "chat.note.dropped": "The draft wasn't created.",
    "chat.note.again": "Look again",
    "chat.note.busy": "The server is busy. Try again in a moment.",
    "chat.note.error.folder_not_found": "That folder doesn't exist any more. Choose another location.",
    "chat.note.error.group_not_found": "That group doesn't exist any more. Choose another location.",
    "chat.note.error.forbidden": "You can't create notes there. Choose another location.",
    "chat.note.error.too_many_requests": "Too many notes in a short time. Try again in a minute.",
    "chat.note.error.failed": "The note couldn't be created. Try again.",
    "chat.note.reason.group_unknown":
      "Couldn't tell which group you mean: none of your groups, or more than one, has that name. Choose a location.",
    "chat.note.reason.group_no_create": "Your role in that group can't create notes. Choose another location.",
    "chat.note.reason.site_off": "This site always asks before writing a group note.",
    "chat.note.reason.group_not_named": "Your question didn't name this group, so nothing was created yet.",
    "chat.note.reason.group_first":
      "Is this the right group? It's the first note AI chat would put here, so you are asked first. Once you create it, automatic mode writes to this group directly.",
    "chat.note.reason.limit": "Chat has reached the number of notes it may create on its own this hour.",
    "chat.note.reason.failed": "The note couldn't be created automatically. You can try again here.",
    "chat.save.button": "Save as a note",
    "chat.save.saved": "Saved as a note",
    "chat.save.format": "This answer has something a note can't hold. Copy it instead.",
  };
  for (const [key, text] of Object.entries(ZH)) it(`zh ${key}`, () => expect(get(chatZhTW, key)).toBe(text));
  for (const [key, text] of Object.entries(EN)) it(`en ${key}`, () => expect(get(chatEn, key)).toBe(text));

  it("the member counts and the sources slot resolve with their counts and slots in both locales", () => {
    expect(i18n.t("chat.note.groupWarning", { count: 1, lng: "en" })).toBe("The group's 1 member can see it as soon as it's created.");
    expect(i18n.t("chat.note.groupWarning", { count: 3, lng: "en" })).toBe("The group's 3 members can see it as soon as it's created.");
    expect(i18n.t("chat.note.groupWarning", { count: 1, lng: "zh-TW" })).toBe("建立後，群組的 1 位成員馬上看得到。");
    expect(i18n.t("chat.note.leftOut", { count: 1, lng: "en" })).toBe("1 outside image or media file was left out.");
    expect(i18n.t("chat.note.leftOut", { count: 2, lng: "zh-TW" })).toBe("有 2 個外部圖片或影音沒有放進來。");
    expect(i18n.t("chat.note.sources", { titles: "‹A›, ‹B›", lng: "zh-TW" })).toBe("整理自 ‹A›, ‹B›");
  });

  it("the sentences that name a title or a group have exactly their slot", () => {
    for (const bundle of [chatEn, chatZhTW]) {
      expect(String(get(bundle, "chat.note.created")).match(/{{\w+}}/g)).toEqual(["{{title}}"]);
      expect(String(get(bundle, "chat.note.trashed")).match(/{{\w+}}/g)).toEqual(["{{title}}"]);
      expect(String(get(bundle, "chat.progress.creating")).match(/{{\w+}}/g)).toEqual(["{{title}}"]);
      expect(String(get(bundle, "chat.note.groupPlace")).match(/{{\w+}}/g)).toEqual(["{{name}}"]);
      expect(String(get(bundle, "chat.write.label")).match(/{{\w+}}/g)).toEqual(["{{mode}}"]);
    }
  });
});

describe("home and composer copy, word for word", () => {
  const ENTRY_ZH: Record<string, string> = {
    "home.ask.starting": "正在開始新對話…",
    "composer.placeholder": "問一個問題…",
    "composer.send": "送出",
    "composer.add": "加入參考資料",
    "composer.over_one": "超過上限 {{count}} 字",
    "composer.over_other": "超過上限 {{count}} 字",
    "sidebar.newConversation": "新增對話",
    "errors.chat_saved_not_started": "已存進你個人的空間資料庫，但無法開始新對話。",
  };
  const ENTRY_EN: Record<string, string> = {
    "home.ask.starting": "Starting a new conversation…",
    "composer.placeholder": "Ask a question…",
    "composer.send": "Send",
    "composer.add": "Add references",
    "composer.over_one": "{{count}} character over the limit",
    "composer.over_other": "{{count}} characters over the limit",
    "sidebar.newConversation": "New conversation",
    "errors.chat_saved_not_started": "Saved in your personal space's library, but a new conversation couldn't be started.",
  };
  const CHAT_ZH: Record<string, string> = {
    "chat.composer.upload": "上傳檔案",
    "chat.composer.library": "從你的空間資料庫選取",
    "chat.composer.link": "新增連結",
    "chat.composer.notes": "選取筆記",
    "chat.composer.cancelUpload": "取消上傳 {{name}}",
    "chat.composer.dismissUpload": "關閉 {{name}}",
    "chat.composer.uploadThenStart": "上傳完成後會開始一條新對話，你打的字會留著。",
    "chat.composer.uploadFailed": "{{name}}：{{reason}}",
    "chat.composer.added": "已加入這條對話的參考資料。",
    "chat.page.titleLabel": "對話標題",
    "chat.select.selected_other": "已選 {{count}} 條",
    "chat.select.delete": "刪除",
    "chat.delete.titleMany_other": "刪除 {{count}} 條對話？",
    "chat.delete.body": "這條對話的提問、回答與還沒套用的修改都會刪除；參考資料裡的筆記、檔案與連結不受影響。",
    "chat.delete.bodyMany": "這些對話的提問、回答與還沒套用的修改都會刪除；參考資料裡的筆記、檔案與連結不受影響。",
    "chat.delete.doneMany_other": "已刪除 {{count}} 條對話。",
    "chat.delete.busySkipped_other": "{{count}} 條對話還在回答或整理，沒有刪除。",
  };
  const CHAT_EN: Record<string, string> = {
    "chat.composer.upload": "Upload a file",
    "chat.composer.library": "Pick from your space library",
    "chat.composer.link": "Add a link",
    "chat.composer.notes": "Pick notes",
    "chat.composer.cancelUpload": "Cancel uploading {{name}}",
    "chat.composer.dismissUpload": "Dismiss: {{name}}",
    "chat.composer.uploadThenStart": "A new conversation opens when the upload finishes. What you typed stays.",
    "chat.composer.uploadFailed": "{{name}}: {{reason}}",
    "chat.composer.added": "Added to this conversation's references.",
    "chat.page.titleLabel": "Conversation title",
    "chat.select.selected_one": "{{count}} selected",
    "chat.select.selected_other": "{{count}} selected",
    "chat.select.delete": "Delete",
    "chat.delete.titleMany_one": "Delete {{count}} conversation?",
    "chat.delete.titleMany_other": "Delete {{count}} conversations?",
    "chat.delete.body": "Its questions, answers and changes you haven't applied are deleted; the notes, files and links in its references aren't touched.",
    "chat.delete.bodyMany": "Their questions, answers and changes you haven't applied are deleted; the notes, files and links in their references aren't touched.",
    "chat.delete.doneMany_one": "Deleted {{count}} conversation.",
    "chat.delete.doneMany_other": "Deleted {{count}} conversations.",
    "chat.delete.busySkipped_one": "{{count}} conversation is still being answered or condensed and wasn't deleted.",
    "chat.delete.busySkipped_other": "{{count}} conversations are still being answered or condensed and weren't deleted.",
  };
  it("the home heading and description exist in both languages", () => {
    for (const raw of [enRaw, zhTWRaw]) {
      for (const key of ["home.ask.title", "home.ask.description"]) {
        const value = get(JSON.parse(raw), key);
        expect(typeof value === "string" && value.length > 0).toBe(true);
      }
    }
  });
  const entryZh = JSON.parse(zhTWRaw) as unknown;
  const entryEn = JSON.parse(enRaw) as unknown;
  for (const [key, text] of Object.entries(ENTRY_ZH)) it(`entry zh ${key}`, () => expect(get(entryZh, key)).toBe(text));
  for (const [key, text] of Object.entries(ENTRY_EN)) it(`entry en ${key}`, () => expect(get(entryEn, key)).toBe(text));
  for (const [key, text] of Object.entries(CHAT_ZH)) it(`zh ${key}`, () => expect(get(chatZhTW, key)).toBe(text));
  for (const [key, text] of Object.entries(CHAT_EN)) it(`en ${key}`, () => expect(get(chatEn, key)).toBe(text));

  it("the entry pack carries no chat.* group", () => {
    expect(Object.keys(entryEn as object)).not.toContain("chat");
    expect(Object.keys(entryZh as object)).not.toContain("chat");
  });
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
    expect(i18n.t("composer.over", { count: 1, lng: "en" })).toBe("1 character over the limit");
    expect(i18n.t("composer.over", { count: 2, lng: "en" })).toBe("2 characters over the limit");
    expect(i18n.t("composer.over", { count: 1, lng: "zh-TW" })).toBe("超過上限 1 字");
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
