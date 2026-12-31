import { render } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import type { ChatFailedReason, ChatToolDisplay } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { cleanStepValue, stepSentence, stepText } from "./step-text";

const en = i18n.getFixedT("en");
const zh = i18n.getFixedT("zh-TW");
const NOTE = "22222222-2222-4222-8222-222222222222";

function shown(display: ChatToolDisplay, t = en): HTMLElement {
  const { container } = render(<p>{stepSentence(display, t)}</p>);
  return container.firstElementChild as HTMLElement;
}
const text = (display: ChatToolDisplay, t = en) => shown(display, t).textContent;
const refs = { notes: 0, files: 0, links: 0, inaccessible: 0, more: false };

describe("stepSentence", () => {
  it("conversation references: every part, joined, with the more sentence", () => {
    const d: ChatToolDisplay = { kind: "conversation_references", notes: 3, files: 1, links: 2, inaccessible: 4, more: true };
    expect(text(d)).toBe(
      "Read this conversation's references: 3 notes; 1 file; 2 links, address and title only; 4 items you can't access. More follow.",
    );
    expect(text(d, zh)).toBe("讀取這條對話的參考資料：筆記 3 篇；檔案 1 個；連結 2 個，只有網址與標題；4 項你無法存取。後面還有。");
  });

  it("parts that are 0 are left out, and there is no more sentence without more", () => {
    expect(text({ kind: "conversation_references", ...refs, notes: 1, inaccessible: 2 })).toBe(
      "Read this conversation's references: 1 note; 2 items you can't access.",
    );
    expect(text({ kind: "conversation_references", ...refs, links: 1 }, zh)).toBe("讀取這條對話的參考資料：連結 1 個，只有網址與標題。");
  });

  it("an empty conversation list gives no sentence", () => {
    expect(stepSentence({ kind: "conversation_references", ...refs }, en)).toBeNull();
  });

  it("a note's references name the note in its own bdi", () => {
    const p = shown({ kind: "references", noteId: NOTE, title: "Plan", ...refs, files: 2, more: true });
    expect(p.textContent).toBe("Read the references of ‹Plan›: 2 files. More follow.");
    expect([...p.querySelectorAll("bdi")].map((b) => b.textContent)).toEqual(["Plan"]);
    expect(text({ kind: "references", noteId: NOTE, title: "計畫", ...refs, notes: 5 }, zh)).toBe("讀取〈計畫〉的參考資料：筆記 5 篇。");
  });

  it("a note with no references says so", () => {
    expect(text({ kind: "references", noteId: NOTE, title: "Plan", ...refs })).toBe("Read the references of ‹Plan›: none.");
    expect(text({ kind: "references", noteId: NOTE, title: "計畫", ...refs }, zh)).toBe("讀取〈計畫〉的參考資料：沒有任何項目。");
  });

  it("an untitled note is named with the title placeholder", () => {
    expect(text({ kind: "outline", noteId: NOTE, title: "" })).toBe("Read the outline of ‹Untitled›");
    expect(text({ kind: "sections", noteId: NOTE, title: " \n", count: 2 })).toBe("Read 2 sections of ‹Untitled›");
    expect(text({ kind: "attachment", noteId: NOTE, title: "", fileName: "a.pdf", readable: true }, zh)).toBe("讀取〈無標題〉的附件「a.pdf」");
  });

  it("a note or file that can't be opened now has no name to show", () => {
    expect(text({ kind: "unavailable", target: "note", readable: true })).toBe("Read a note you can't open now");
    expect(text({ kind: "unavailable", target: "file", readable: true })).toBe("Read a file you can't open now");
    expect(text({ kind: "unavailable", target: "file", readable: false })).toBe("The text of a file you can't open now couldn't be read");
    expect(text({ kind: "unavailable", target: "note", readable: true }, zh)).toBe("讀取一篇目前無法存取的筆記");
    expect(text({ kind: "unavailable", target: "file", readable: true }, zh)).toBe("讀取一個目前無法存取的檔案");
    expect(text({ kind: "unavailable", target: "file", readable: false }, zh)).toBe("一個目前無法存取的檔案，內文當時無法讀取");
  });

  it("search and list", () => {
    expect(text({ kind: "search", query: "budget", count: 1 })).toBe("Searched “budget” — 1 note");
    expect(text({ kind: "search", query: "budget", count: 7 })).toBe("Searched “budget” — 7 notes");
    expect(text({ kind: "search", query: "預算", count: 7 }, zh)).toBe("搜尋「預算」— 7 篇");
    expect(text({ kind: "list", count: 12 })).toBe("Listed notes — 12");
    expect(text({ kind: "list", count: 12 }, zh)).toBe("列出筆記 — 12 篇");
  });

  it("a search of the three kinds gives a number for each", () => {
    const d: ChatToolDisplay = { kind: "search", query: "budget", count: 2, attachments: 1, library: 0 };
    expect(text(d)).toBe("Searched “budget” — 2 notes, 1 attachment, 0 references");
    expect(text(d, zh)).toBe("搜尋「budget」— 筆記 2 篇、筆記附件 1 個、參考資料 0 個");
  });

  it("a kind that wasn't searched isn't mentioned", () => {
    expect(text({ kind: "search", query: "filetype:pdf", attachments: 1, library: 2 })).toBe("Searched “filetype:pdf” — 1 attachment, 2 references");
    expect(text({ kind: "search", query: "budget", library: 0, incomplete: ["library"] })).toBe("Searched “budget” — references not fully searched");
  });

  it("a kind that wasn't fully searched is never given an exact number, nor 0", () => {
    const d: ChatToolDisplay = { kind: "search", query: "budget", count: 0, attachments: 3, library: 0, incomplete: ["note", "attachment"] };
    expect(text(d)).toBe("Searched “budget” — notes not fully searched, at least 3 attachments (not fully searched), 0 references");
    expect(text(d, zh)).toBe("搜尋「budget」— 筆記沒搜完、筆記附件至少 3 個（沒搜完）、參考資料 0 個");
    expect(text({ kind: "search", query: "budget", count: 4, incomplete: ["note"] }, zh)).toBe("搜尋「budget」— 筆記至少 4 篇（沒搜完）");
  });

  it("a search inside one file", () => {
    const d: ChatToolDisplay = { kind: "search_file", fileName: "plan.pdf", query: "budget", count: 12, noteId: NOTE, source: "attachment" };
    expect(text(d)).toBe("Searched for “budget” in the file “plan.pdf” — 12 places");
    expect(text(d, zh)).toBe("在檔案「plan.pdf」裡搜尋「budget」— 12 處");
  });

  it("outline, section and sections", () => {
    expect(text({ kind: "outline", noteId: NOTE, title: "Plan" })).toBe("Read the outline of ‹Plan›");
    expect(text({ kind: "section", noteId: NOTE, title: "Plan" })).toBe("Read a section of ‹Plan›");
    expect(text({ kind: "sections", noteId: NOTE, title: "Plan", count: 1 })).toBe("Read 1 section of ‹Plan›");
    expect(text({ kind: "sections", noteId: NOTE, title: "Plan", count: 3 })).toBe("Read 3 sections of ‹Plan›");
    expect(text({ kind: "outline", noteId: NOTE, title: "計畫" }, zh)).toBe("讀取〈計畫〉的大綱");
    expect(text({ kind: "sections", noteId: NOTE, title: "計畫", count: 3 }, zh)).toBe("讀取〈計畫〉的 3 段");
  });

  it("attachments, readable or not, by reason", () => {
    const base = { kind: "attachment" as const, noteId: NOTE, title: "Plan", fileName: "a.pdf" };
    const p = shown({ ...base, readable: true });
    expect(p.textContent).toBe("Read the attachment “a.pdf” in ‹Plan›");
    expect([...p.querySelectorAll("bdi")].map((b) => b.textContent)).toEqual(["a.pdf", "Plan"]);
    expect(text({ ...base, readable: false, reason: "pending" })).toBe("The text of the attachment “a.pdf” can't be read yet (not extracted)");
    expect(text({ ...base, readable: false, reason: "unsupported" })).toBe("The text of the attachment “a.pdf” can't be read (file type not supported)");
    expect(text({ ...base, readable: false, reason: "failed" })).toBe("The text of the attachment “a.pdf” can't be read (extraction failed)");
    expect(text({ ...base, readable: false })).toBe("The text of the attachment “a.pdf” can't be read (extraction failed)");
    expect(text({ ...base, title: "計畫", readable: true }, zh)).toBe("讀取〈計畫〉的附件「a.pdf」");
    expect(text({ ...base, readable: false, reason: "pending" }, zh)).toBe("附件「a.pdf」的內文無法讀取（尚未抽取）");
  });

  it("a file read without a note", () => {
    const d = { kind: "reference_file" as const, noteId: null, title: null, fileName: "a.pdf", readable: true };
    const p = shown(d);
    expect(p.textContent).toBe("Read the file “a.pdf”");
    expect([...p.querySelectorAll("bdi")].map((b) => b.textContent)).toEqual(["a.pdf"]);
    expect(text(d, zh)).toBe("讀取檔案「a.pdf」");
  });

  it("a file read through a note's references names the note; an empty title shows the placeholder", () => {
    const d = { kind: "reference_file" as const, noteId: NOTE, title: "Plan", fileName: "a.pdf", readable: true };
    const p = shown(d);
    expect(p.textContent).toBe("Read the file “a.pdf” referenced by ‹Plan›");
    expect([...p.querySelectorAll("bdi")].map((b) => b.textContent)).toEqual(["a.pdf", "Plan"]);
    expect(text({ ...d, title: "計畫" }, zh)).toBe("讀取〈計畫〉參考的檔案「a.pdf」");
    expect(text({ ...d, title: "" }, zh)).toBe("讀取〈無標題〉參考的檔案「a.pdf」");
    expect(text({ ...d, title: null })).toBe("Read the file “a.pdf” referenced by ‹Untitled›");
  });

  it("an unreadable file, by reason, without a title", () => {
    const base = { kind: "reference_file" as const, noteId: NOTE, title: "Plan", fileName: "a.pdf", readable: false };
    expect(text({ ...base, reason: "pending" })).toBe("The text of the file “a.pdf” can't be read yet (not extracted)");
    expect(text({ ...base, reason: "unsupported" })).toBe("The text of the file “a.pdf” can't be read (file type not supported)");
    expect(text({ ...base, noteId: null, title: null, reason: "failed" })).toBe("The text of the file “a.pdf” can't be read (extraction failed)");
    expect(text({ ...base })).toBe("The text of the file “a.pdf” can't be read (extraction failed)");
    expect(text({ ...base, reason: "toString" as "failed" })).toBe("The text of the file “a.pdf” can't be read (extraction failed)");
    expect(text({ ...base, reason: "pending" }, zh)).toBe("檔案「a.pdf」的內文無法讀取（尚未抽取）");
    expect(text({ ...base, reason: "unsupported" }, zh)).toBe("檔案「a.pdf」的內文無法讀取（不支援）");
    expect(text({ ...base, reason: "failed" }, zh)).toBe("檔案「a.pdf」的內文無法讀取（抽取失敗）");
  });

  it("a conversation's file count is neutral about whether the content can be read", () => {
    const d: ChatToolDisplay = { kind: "conversation_references", notes: 0, files: 2, links: 1, inaccessible: 0, more: false };
    expect(text(d)).toBe("Read this conversation's references: 2 files; 1 link, address and title only.");
    expect(text(d, zh)).toBe("讀取這條對話的參考資料：檔案 2 個；連結 1 個，只有網址與標題。");
  });

  const FAILED: Array<[ChatFailedReason, string, string]> = [
    ["not_found", "A note or file that doesn't exist or that you can't read, or a file of a type the site doesn't read text from", "找不到或無權讀取的筆記或檔案，或站台不讀取內文的檔案類型"],
    ["section_not_found", "The section it asked for doesn't exist.", "要讀的那一段不存在。"],
    ["too_many_requests", "Too many reads in a short time", "讀取太頻繁"],
    ["budget_exhausted", "This question's reading allowance is used up", "本題的讀取額度已用完"],
    [
      "internal",
      "Something went wrong on the site while reading. Nothing was read in this step; the assistant will carry on answering.",
      "讀取時站台出了問題，這一步沒有讀到內容；助理會繼續回答。",
    ],
    ["invalid_arguments", "The assistant's request in this step couldn't be carried out.", "助理這一步的讀取要求無法執行。"],
    ["unknown_tool", "The assistant's request in this step couldn't be carried out.", "助理這一步的讀取要求無法執行。"],
  ];
  it.each(FAILED)("failed %s has its sentence and no code or tool name", (reason, enText, zhText) => {
    const shownEn = text({ kind: "failed", reason });
    expect(shownEn).toBe(enText);
    expect(text({ kind: "failed", reason }, zh)).toBe(zhText);
    expect(shownEn).not.toMatch(/[a-z]+_[a-z]+/);
  });

  it("a read outside the conversation's references", () => {
    expect(text({ kind: "failed", reason: "out_of_scope" })).toBe("A note or file that isn't in this conversation's references");
    expect(text({ kind: "failed", reason: "out_of_scope" }, zh)).toBe("不在這條對話參考資料裡的筆記或檔案");
  });

  it("nothing to read gives no sentence: the answer's own line says it", () => {
    expect(stepSentence({ kind: "no_references" }, en)).toBeNull();
  });

  it("a kind or failure reason this client doesn't know gives no sentence and doesn't throw", () => {
    expect(stepSentence({ kind: "read_file", fileId: "x" } as unknown as ChatToolDisplay, en)).toBeNull();
    expect(stepSentence({ kind: "failed", reason: "new_reason" } as unknown as ChatToolDisplay, en)).toBeNull();
    expect(stepSentence({ kind: "failed", reason: "toString" } as unknown as ChatToolDisplay, en)).toBeNull();
  });

  it("values lose control and bidi characters and each sits on one line in its own bdi", () => {
    const dirty = "Pl\nan\r\t\u0007\u0085\u202Ax\u202Ey\u2066z\u2069";
    const p = shown({ kind: "attachment", noteId: NOTE, title: dirty, fileName: `a\n\u202E.pdf`, readable: true });
    expect([...p.querySelectorAll("bdi")].map((b) => b.textContent)).toEqual(["a.pdf", "Planxyz"]);
    expect(p.textContent).not.toMatch(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/u);
    const q = shown({ kind: "search", query: "a\nRead the outline\u202E", count: 1 });
    expect(q.querySelector("bdi")?.textContent).toBe("aRead the outline");
    const r = shown({ kind: "references", noteId: NOTE, title: "x\u2067y", ...refs, notes: 1 });
    expect(r.querySelector("bdi")?.textContent).toBe("xy");
  });

  it("file names and note titles of a read file lose control and bidi characters", () => {
    const dirty = "Pl\nan\u202Ax\u2066y\u2069";
    const named = shown({ kind: "reference_file", noteId: NOTE, title: dirty, fileName: "a\n\u202E.pdf\u0007", readable: true });
    expect([...named.querySelectorAll("bdi")].map((b) => b.textContent)).toEqual(["a.pdf", "Planxy"]);
    expect(named.textContent).not.toMatch(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/u);
    const conv = shown({ kind: "reference_file", noteId: null, title: null, fileName: "b\r\n\u2067.txt", readable: true });
    expect(conv.querySelector("bdi")?.textContent).toBe("b.txt");
    const unread = shown({ kind: "reference_file", noteId: null, title: null, fileName: "c\n\u202E.pdf", readable: false, reason: "failed" });
    expect(unread.querySelector("bdi")?.textContent).toBe("c.pdf");
    expect(unread.textContent).not.toMatch(/[\p{Cc}\u202A-\u202E\u2066-\u2069]/u);
  });

  it("a value that looks like the internal placeholder is shown as written", () => {
    const odd = `${String.fromCharCode(0xe000)}0${String.fromCharCode(0xe001)}`;
    const p = shown({ kind: "outline", noteId: NOTE, title: odd });
    expect([...p.querySelectorAll("bdi")].map((b) => b.textContent)).toEqual([odd]);
  });
});

describe("stepText", () => {
  it("is the same sentence as plain text, each value cleaned and isolated", () => {
    expect(stepText({ kind: "attachment", noteId: NOTE, title: "Pl\nan", fileName: "a\u202E.pdf", readable: true }, en)).toBe(
      "Read the attachment “\u2068a.pdf\u2069” in ‹\u2068Plan\u2069›",
    );
    expect(stepText({ kind: "list", count: 12 }, en)).toBe("Listed notes — 12");
    expect(stepText({ kind: "no_references" }, en)).toBeNull();
  });
});

describe("cleanStepValue", () => {
  it("removes C0 and C1 controls, embeddings, overrides and isolates, and keeps the rest", () => {
    expect(cleanStepValue("a\u0000b\u001Fc\u007Fd\u009Fe\u202Af\u202Bg\u202Ch\u202Di\u202Ej\u2066k\u2067l\u2068m\u2069n")).toBe("abcdefghijklmn");
    expect(cleanStepValue("計畫 \u200F ok")).toBe("計畫 \u200F ok");
  });
});
