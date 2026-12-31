import { describe, expect, it } from "vitest";
import { SITE_LIMIT_KEYS, SITE_LIMITS, type SiteLimitKey } from "@knotebook/shared";
import enRaw from "./en.json?raw";
import zhTWRaw from "./zh-TW.json?raw";
import managementEn from "./management.en.json";
import managementZhTW from "./management.zh-TW.json";

function get(obj: unknown, path: string): unknown {
  return path.split(".").reduce<unknown>((o, k) => (o && typeof o === "object" ? (o as Record<string, unknown>)[k] : undefined), obj);
}

const bundles = [
  ["en", managementEn],
  ["zh-TW", managementZhTW],
] as const;

describe.each(bundles)("site limits copy (%s)", (_lang, bundle) => {
  it.each(SITE_LIMIT_KEYS.map((k) => [k]))("%s has a label and a description", (key) => {
    for (const field of ["label", "description"]) {
      const v = get(bundle, `admin.limits.items.${key}.${field}`);
      expect(typeof v, `${key}.${field}`).toBe("string");
      expect((v as string).trim().length).toBeGreaterThan(0);
    }
  });

  it.each(SITE_LIMIT_KEYS.map((k) => [k]))("%s name and description are in that locale's script (zh-TW contains Chinese, en does not)", (key) => {
    const cjk = /[一-鿿]/;
    for (const field of ["label", "description"]) {
      const v = get(bundle, `admin.limits.items.${key}.${field}`) as string;
      if (_lang === "zh-TW") expect(cjk.test(v), `${key}.${field}`).toBe(true);
      else expect(cjk.test(v), `${key}.${field}`).toBe(false);
    }
  });

  it("every used category has a name", () => {
    const categories = new Set(Object.values(SITE_LIMITS).map((d) => d.category));
    for (const c of categories) {
      const v = get(bundle, `admin.limits.categories.${c}`);
      expect(typeof v, c).toBe("string");
      expect((v as string).length).toBeGreaterThan(0);
    }
  });

  it("page title, description, save button, consequence of lowering, and the 'value out of adjustable range' message are present", () => {
    for (const path of [
      "admin.limits.title",
      "admin.limits.description",
      "admin.limits.actions.save",
      "admin.limits.actions.resetDefault",
      "admin.limits.actions.resetAuto",
      "admin.limits.consequences.parseTimeoutMs",
      "admin.limits.consequences.parseWorkerMemoryMb",
      "admin.limits.consequences.parseQueueWaitMs",
      "admin.limits.memoryWarning_one",
      "admin.limits.memoryWarning_other",
      "admin.limits.invalidRange",
      "admin.limits.validation.notInteger",
      "admin.limits.validation.outOfRange",
      "admin.limits.changes.heading",
      "admin.limits.changes.actorGone",
    ]) {
      expect(typeof get(bundle, path), path).toBe("string");
    }
  });
});

describe("main file", () => {
  it("admin.nav.limits in both languages", () => {
    expect(get(JSON.parse(enRaw), "admin.nav.limits")).toBe("Site limits");
    expect(get(JSON.parse(zhTWRaw), "admin.nav.limits")).toBe("站台限制");
  });

  it("errors.limit_locked_by_env verbatim", () => {
    expect(get(JSON.parse(enRaw), "errors.limit_locked_by_env")).toBe("This setting is set in the server's .env file. Change it there and restart the server.");
    expect(get(JSON.parse(zhTWRaw), "errors.limit_locked_by_env")).toBe("這一項由伺服器的 .env 設定，請改 .env 並重啟伺服器。");
  });

  it("errors.limit_relation verbatim", () => {
    expect(get(JSON.parse(enRaw), "errors.limit_relation")).toBe("The idle limit for a step can't be longer than the time per question.");
    expect(get(JSON.parse(zhTWRaw), "errors.limit_relation")).toBe("每步閒置時限不能比每題總時間長。");
  });

  it("errors.limit_relation_chat_rate verbatim", () => {
    expect(get(JSON.parse(enRaw), "errors.limit_relation_chat_rate")).toBe(
      "The AI chat rate limit can't be lower than the steps per question. The two are in different sections: save the rate limit first when raising both, and the steps first when lowering both.",
    );
    expect(get(JSON.parse(zhTWRaw), "errors.limit_relation_chat_rate")).toBe(
      "「AI 對話」速率限制不能低於「每題步數」。這兩項在不同區塊：一起調高時先存速率限制，一起調低時先存每題步數。",
    );
  });
});

const LABELS: Record<string, [string, string]> = {
  uploadMaxMib: ["Upload size limit", "上傳檔案大小上限"],
  uploadMediaMaxMib: ["Audio and video size limit", "音訊與影片大小上限"],
  noteMaxBytes: ["Note size limit", "筆記大小上限"],
  parseWorkers: ["Number of parse workers","解析 worker 數"],
  parseWorkerMemoryMb: ["Memory per worker", "每個 worker 記憶體上限"],
  parseTimeoutMs: ["Parse time limit", "解析時限"],
  parseQueueWaitMs: ["Longest wait for a worker", "排隊最長等待"],
  rateTokenRead: ["API and MCP reads", "API／MCP 讀取次數"],
  rateTokenWrite: ["API and MCP writes", "API／MCP 寫入次數"],
  rateContentRead: ["Note content reads", "讀筆記內容次數"],
  rateEdit: ["Note content writes", "寫筆記內容次數"],
  rateSearch: ["Searches", "全文搜尋次數"],
  rateUpload: ["Uploads and copies", "上傳與複製次數"],
  rateAi: ["AI actions", "站內 AI 次數"],
  rateTransferExport: ["Bulk downloads", "批次下載次數"],
  rateTransferWrite: ["Bulk write-backs", "批次寫回次數"],
  exportConcurrency: ["Simultaneous packings", "同時打包數"],
  exportMaxNotes: ["Notes per download", "每包篇數上限"],
  exportPerUser: ["Downloads per person", "每人同時下載上限"],
  exportQueueMax: ["Download queue size", "下載佇列上限"],
  exportQueueWaitMs: ["Longest queue wait", "下載排隊最長等待"],
  exportIdleMs: ["Idle limit while sending", "傳輸閒置上限"],
  extractFileMaxMib: ["Largest file to extract", "抽取的檔案大小上限"],
  extractMaxPages: ["Most pages per file", "每份檔案的頁數上限"],
  extractTextMaxChars: ["Most extracted text per file", "每份檔案抽出的文字上限"],
  extractTimeoutMs: ["Extraction time limit", "抽取時間上限"],
  rateExtractionRetry: ["Text retries", "重新讀取內文次數"],
  sessionTtlSeconds: ["Web sign-in lasts", "網頁登入有效期"],
  apiTokensPerUser: ["Active API tokens per person", "每人有效 API token 上限"],
  rateAiChat: ["AI chat", "AI 對話"],
  rateAiChatAutoNotes: ["Notes chat creates on its own", "對話自動建立的筆記數"],
  rateAiChatAutoEdits: ["Notes chat changes on its own", "對話自動修改的筆記數"],
  aiChatMaxSteps: ["Steps per question", "每題步數"],
  aiChatTimeoutMs: ["Time per question", "每題總時間"],
  aiChatIdleMs: ["Idle limit per step", "每步閒置時限"],
  aiChatQuestionChars: ["Question length", "題目長度"],
  aiChatStepTextChars: ["Text per step", "每步文字上限"],
  aiChatResponseBytes: ["Response size per step", "每步回應的大小"],
  aiChatHistoryChars: ["History sent with a question", "追問時送回的歷史"],
  aiChatAnsweringPerUser: ["Conversations answering at once per person", "每人同時回答的對話數"],
  aiChatMaxToolCalls: ["Reads per question", "每題讀取次數"],
  aiChatToolResultChars: ["Characters read per question", "每題讀取的字元"],
  aiChatListChars: ["Characters per list", "每次清單的字元"],
  aiChatReferencesListChars: ["Characters of the reference list", "對話參考資料清單的字元"],
  aiChatSearchLimit: ["Results per search", "每次搜尋的結果數"],
  aiChatListNotesLimit: ["Notes per list", "每次列筆記的篇數"],
  aiChatConversationsPerUser: ["Conversations per person", "每人對話數"],
  aiChatMessagesPerConversation: ["Messages per conversation", "每條對話的訊息數"],
  aiChatReferencesPerConversation: ["References per conversation", "每條對話的參考資料"],
};

const DESCRIPTION_MARKERS: Record<string, [string, string]> = {
  uploadMaxMib: ["upload", "檔案"],
  uploadMediaMaxMib: ["audio", "音訊"],
  noteMaxBytes: ["note's", "單篇"],
  parseWorkers: ["same time", "Markdown"],
  parseWorkerMemoryMb: ["Memory each worker", "每個 worker 可用的記憶體"],
  parseTimeoutMs: ["conversion may run", "轉換"],
  parseQueueWaitMs: ["free worker", "空閒"],
  rateTokenRead: ["Read requests", "MCP 讀取"],
  rateTokenWrite: ["Write requests", "MCP 寫入"],
  rateContentRead: ["Note content reads", "讀取筆記內容"],
  rateEdit: ["Note content writes", "寫入筆記內容"],
  rateSearch: ["Full-text", "全文搜尋"],
  rateUpload: ["Files uploaded", "上傳檔案"],
  rateAi: ["AI requests", "站內 AI"],
  rateTransferExport: ["download a whole range", "整包下載"],
  rateTransferWrite: ["write-back", "批次寫回"],
  exportConcurrency: ["packed at the same time", "同時打包"],
  exportMaxNotes: ["notes one download may contain", "單包篇數"],
  exportPerUser: ["one person can have", "每人"],
  exportQueueMax: ["wait in line", "可容納"],
  exportQueueWaitMs: ["waits in the queue", "在佇列中最久等"],
  exportIdleMs: ["stopped reading", "停著不讀"],
  extractFileMaxMib: ["larger than this", "超過這個大小"],
  extractMaxPages: ["Pages past", "頁數"],
  extractTextMaxChars: ["Text past", "文字不保留"],
  extractTimeoutMs: ["works on one file", "最久花多少時間"],
  rateExtractionRetry: ["read again", "重新讀取檔案內文"],
  sessionTtlSeconds: ["sign-in", "網頁登入"],
  apiTokensPerUser: ["revoke", "撤銷"],
  rateAiChat: ["Model steps", "模型步數"],
  rateAiChatAutoNotes: ["without asking first", "不先詢問"],
  rateAiChatAutoEdits: ["change for one person", "修改幾篇"],
  aiChatMaxSteps: ["back and forth", "來回"],
  aiChatTimeoutMs: ["longest one question can run", "最長跑多久"],
  aiChatIdleMs: ["send nothing", "沒送任何東西"],
  aiChatQuestionChars: ["paste", "貼進題目"],
  aiChatStepTextChars: ["cuts long drafts short", "截斷長的草稿"],
  aiChatResponseBytes: ["bytes per character", "位元組"],
  aiChatHistoryChars: ["earlier questions", "先前問答"],
  aiChatAnsweringPerUser: ["at the same time", "同時"],
  aiChatMaxToolCalls: ["counts once per section", "每段算一次"],
  aiChatToolResultChars: ["Total characters", "讀取結果總字元"],
  aiChatListChars: ["multi-section read", "每次最多送幾個字元"],
  aiChatReferencesListChars: ["at the start of each question", "每題開頭"],
  aiChatSearchLimit: ["one search returns", "一次搜尋"],
  aiChatListNotesLimit: ["one note list returns", "列筆記一次"],
  aiChatConversationsPerUser: ["sidebar list", "側欄清單"],
  aiChatMessagesPerConversation: ["start a new one", "開新對話"],
  aiChatReferencesPerConversation: ["as for a note", "和筆記的參考資料相同"],
};

describe("names and descriptions pinned per entry", () => {
  it("the table covers every registry entry", () => {
    expect(Object.keys(LABELS).sort()).toEqual([...SITE_LIMIT_KEYS].sort());
    expect(Object.keys(DESCRIPTION_MARKERS).sort()).toEqual([...SITE_LIMIT_KEYS].sort());
  });

  describe.each([
    ["en", managementEn, 0],
    ["zh-TW", managementZhTW, 1],
  ] as const)("%s", (_lang, bundle, col) => {
    it.each(SITE_LIMIT_KEYS.map((k) => [k]))("%s name verbatim", (key) => {
      expect(get(bundle, `admin.limits.items.${key}.label`)).toBe(LABELS[key]![col]);
    });

    it.each(SITE_LIMIT_KEYS.map((k) => [k]))("%s description contains its own term and none from other entries in the category", (key) => {
      const desc = (k: string) => get(bundle, `admin.limits.items.${k}.description`) as string;
      const category = SITE_LIMITS[key].category;
      expect(desc(key), key).toContain(DESCRIPTION_MARKERS[key]![col]);
      for (const other of SITE_LIMIT_KEYS) {
        if (other === key || SITE_LIMITS[other].category !== category) continue;
        expect(desc(other), `${other} 不該含 ${key} 的詞`).not.toContain(DESCRIPTION_MARKERS[key]![col]);
      }
    });
  });

  it("consequence of lowering (zh-TW) verbatim", () => {
    expect(get(managementZhTW, "admin.limits.consequences.parseTimeoutMs")).toBe(
      "調低後，整段密集格式（例如大量換行分隔的字）的寫入可能被拒；讀出與批次下載的時限是這個值的 3 倍，太低時大筆記可能讀不出來。",
    );
    expect(get(managementZhTW, "admin.limits.consequences.parseWorkerMemoryMb")).toBe(
      "調低後，整段密集格式（量過的要 640–768 MiB）與巢狀很深的格式可能被拒，大筆記的讀出也可能因記憶體不足失敗；worker 也會更常換新，處理速度可能變慢。",
    );
    expect(get(managementZhTW, "admin.limits.consequences.parseQueueWaitMs")).toBe(
      "比「4 × 解析時限＋5 秒」短時，排在一件慢工作後面的請求可能先收到忙碌錯誤。",
    );
  });

  const BOTH_WAYS: SiteLimitKey[] = [
    "uploadMaxMib",
    "extractFileMaxMib",
    "parseWorkers",
    "parseQueueWaitMs",
    "rateTokenRead",
    "rateTokenWrite",
    "rateContentRead",
    "rateEdit",
    "rateSearch",
    "rateUpload",
    "rateAi",
    "rateTransferExport",
    "rateTransferWrite",
    "rateExtractionRetry",
    "rateAiChatAutoNotes",
    "rateAiChatAutoEdits",
    "exportMaxNotes",
    "sessionTtlSeconds",
    "apiTokensPerUser",
  ];
  it.each(BOTH_WAYS)("%s: the description says what raising and lowering it do", (key) => {
    const path = `admin.limits.items.${key}.description`;
    for (const word of ["Raising", "Lowering"]) expect(get(managementEn, path)).toContain(word);
    for (const word of ["調高", "調低"]) expect(get(managementZhTW, path)).toContain(word);
  });

  // The other direction is said in different words, or in the row's "consequences" note.
  it.each<[SiteLimitKey, string[], string[]]>([
    ["noteMaxBytes", ["Lowering"], ["調低"]],
    ["parseWorkerMemoryMb", ["Raising"], ["調高"]],
    ["parseTimeoutMs", ["Raising"], ["調高"]],
    ["rateAiChat", ["More", "Less"], ["調高", "調低"]],
    ["aiChatMaxSteps", ["When raising this", "Fewer steps"], ["調高", "步數較少時"]],
    ["aiChatTimeoutMs", ["Longer", "shorter"], ["調長", "調短"]],
    ["aiChatIdleMs", ["Longer", "shorter"], ["調長", "調短"]],
    ["aiChatStepTextChars", ["lower"], ["調低"]],
    ["aiChatHistoryChars", ["More", "less"], ["調高", "調低"]],
    ["aiChatToolResultChars", ["More", "less"], ["調高", "調低"]],
    ["aiChatListNotesLimit", ["More", "Lower"], ["調高", "調低"]],
  ])("%s: the description names the direction it is about", (key, en, zhTW) => {
    const path = `admin.limits.items.${key}.description`;
    for (const word of en) expect(get(managementEn, path)).toContain(word);
    for (const word of zhTW) expect(get(managementZhTW, path)).toContain(word);
  });

  it.each<SiteLimitKey>(["aiChatHistoryChars", "aiChatToolResultChars"])("%s: says it only counts for models with no context size", (key) => {
    const path = `admin.limits.items.${key}.description`;
    expect(get(managementEn, path)).toContain("Only for models with no context size set");
    expect(get(managementZhTW, path)).toContain("只用在沒有填 context 大小的模型");
  });

  it("aiChatToolResultChars: says it also caps generating a change again, with any model", () => {
    const path = "admin.limits.items.aiChatToolResultChars.description";
    expect(get(managementEn, path)).toContain("With any model, this is also the most");
    expect(get(managementZhTW, path)).toContain("不論用哪個模型，重新產生一處修改時");
  });

  it("rateAiChat: says condensing takes steps too", () => {
    const path = "admin.limits.items.rateAiChat.description";
    expect(get(managementEn, path)).toContain("Condensing earlier messages takes 1 to 3 more");
    expect(get(managementZhTW, path)).toContain("整理前文另外會用 1～3 次");
  });

  it("aiChatReferencesListChars: the ceiling from the reading limit is for models with no context size", () => {
    const path = "admin.limits.items.aiChatReferencesListChars.description";
    expect(get(managementEn, path)).toContain("With no context size set, any amount above");
    expect(get(managementZhTW, path)).toContain("沒填 context 大小的模型，超過");
  });

  it.each<SiteLimitKey>(["aiChatMaxSteps", "aiChatSearchLimit", "aiChatListNotesLimit"])("%s: doesn't name the reading limit, which a model with a context size ignores", (key) => {
    const path = `admin.limits.items.${key}.description`;
    expect(get(managementEn, path)).not.toContain("characters read per question");
    expect(get(managementZhTW, path)).not.toContain("「每題讀取的字元」");
  });

  it.each<SiteLimitKey>(["extractFileMaxMib", "extractMaxPages", "extractTextMaxChars", "extractTimeoutMs"])("%s: files already extracted aren't extracted again on their own", (key) => {
    const path = `admin.limits.items.${key}.description`;
    expect(get(managementEn, path)).toMatch(/are not extracted again on their own\.$/);
    expect(get(managementZhTW, path)).toMatch(/不會自動重新抽取。$/);
  });

  it("copy of the rows with a recommended range: every key exists in both languages", () => {
    for (const bundle of [managementEn, managementZhTW]) {
      for (const path of [
        "admin.limits.recommended.hint",
        "admin.limits.recommended.hintWindow",
        "admin.limits.recommended.current",
        "admin.limits.recommended.tooSmall",
        "admin.limits.recommended.tooLarge",
        "admin.limits.recommended.riskTitle",
        "admin.limits.recommended.risk.disk",
        "admin.limits.recommended.risk.proxy",
        "admin.limits.recommended.risk.restart",
        "admin.limits.recommended.risk.temp",
        "admin.limits.recommended.risk.load",
        "admin.limits.recommended.risk.runaway",
        "admin.limits.recommended.risk.modelCost",
        "admin.limits.recommended.risk.packing",
        "admin.limits.recommended.risk.archive",
        "admin.limits.recommended.risk.extractorDisk",
        "admin.limits.recommended.risk.extractorTime",
        "admin.limits.recommended.risk.extractorQueue",
      ]) {
        expect(typeof get(bundle, path), path).toBe("string");
      }
    }
  });

  it("the separator in the range hint is ' · '", () => {
    expect(get(managementZhTW, "admin.limits.defaultAndRange")).toBe("預設 {{default}} · 範圍 {{min}}–{{max}}");
    expect(get(managementZhTW, "admin.limits.defaultAndRangeWindow")).toBe("預設 {{default}} · 範圍 {{min}}–{{max}} · 每 {{window}}");
    expect(get(managementEn, "admin.limits.recommended.hintWindow")).toBe("Default {{default}} · Recommended {{min}}–{{max}} · per {{window}}");
    expect(get(managementZhTW, "admin.limits.recommended.hintWindow")).toBe("預設 {{default}} · 建議 {{min}}–{{max}} · 每 {{window}}");
  });
});
