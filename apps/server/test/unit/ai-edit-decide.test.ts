import { describe, expect, it } from "vitest";
import type { ChatWriteChoice, ChatWriteMode } from "@knotebook/shared";
import { decideNoteEdits, pointsAtNote } from "../../src/ai/edits/decide.js";

const ID = "0b0c2f7e-8d1a-4e3b-9c6f-2a7d4e1b8c91";
const OTHER = "1b0c2f7e-8d1a-4e3b-9c6f-2a7d4e1b8c91";

describe("decideNoteEdits", () => {
  const ASK = { automatic: false, reason: null };
  const AUTO = { automatic: true };
  const no = (reason: string) => ({ automatic: false, reason });
  const both = (own: ChatWriteChoice, shared: ChatWriteChoice) => ({ own, shared });
  it.each<[string, ChatWriteMode, ReturnType<typeof both>, boolean, boolean, boolean, unknown]>([
    // mode, choices, own, siteAllowsShared, pointedAt
    ["asking first, whatever else holds", "ask", both("auto", "auto"), true, true, true, ASK],
    ["asking first, someone else's note", "ask", both("auto", "auto"), false, false, false, ASK],
    ["automatic, own", "auto", both("ask", "ask"), true, true, true, AUTO],
    ["automatic, own, with the site switch off", "auto", both("ask", "ask"), true, false, true, AUTO],
    ["automatic, own, not pointed at", "auto", both("ask", "ask"), true, true, false, no("not_named")],
    ["automatic, shared", "auto", both("ask", "ask"), false, true, true, AUTO],
    ["automatic, shared, with the site switch off", "auto", both("ask", "ask"), false, false, true, no("site_off")],
    ["automatic, shared, switch off and not pointed at", "auto", both("ask", "ask"), false, false, false, no("site_off")],
    ["automatic, shared, not pointed at", "auto", both("ask", "ask"), false, true, false, no("not_named")],
    ["custom, own automatic", "custom", both("auto", "ask"), true, false, true, AUTO],
    ["custom, own asks", "custom", both("ask", "auto"), true, true, true, ASK],
    ["custom, shared automatic", "custom", both("ask", "auto"), false, true, true, AUTO],
    ["custom, shared asks, also with the site switch off", "custom", both("auto", "ask"), false, false, false, ASK],
    ["a mode this version doesn't know", "later" as ChatWriteMode, both("auto", "auto"), true, true, true, ASK],
  ])("%s", (_what, mode, choices, own, siteAllowsShared, pointedAt, expected) => {
    expect(decideNoteEdits({ mode, choices, own, siteAllowsShared, pointedAt })).toEqual(expected);
  });
});

describe("pointsAtNote", () => {
  const points = (title: string, question: string, o: { own?: boolean; others?: string[]; open?: string | null; references?: string[] } = {}) =>
    pointsAtNote({ note: { id: ID, title, own: o.own ?? true }, openNoteId: o.open ?? null, referenceNoteIds: new Set(o.references ?? []), question, visibleTitles: [title, ...(o.others ?? [])] });

  it.each([true, false])("the open note and a reference count without a word about them (own %s)", own => {
    expect(points("Plan", "shorten this", { own })).toBe(false);
    expect(points("Plan", "shorten this", { own, open: ID.toUpperCase() })).toBe(true);
    expect(points("Plan", "shorten this", { own, references: [ID] })).toBe(true);
    expect(points("Plan", "shorten this", { own, open: OTHER, references: [OTHER] })).toBe(false);
  });

  it.each([
    ["整理", "幫我整理這些重點"],
    ["會議", "把會議的時間改成三點"],
    ["Plan", "plan the week and fix the plan"],
    ["四個字的", "改四個字的"],
  ])("a title of fewer than 5 characters needs quotes: %s", (title, question) => {
    expect(points(title, question)).toBe(false);
    expect(points(title, `${question}：「${title}」`)).toBe(true);
    expect(points(title, `${question}：「${title}」`, { own: false })).toBe(true);
  });

  it("5 characters are enough for one's own note, counted as people see them", () => {
    expect(points("五個字標題", "改五個字標題的第一段")).toBe(true);
    expect(points("a👩‍💻bc", "fix a👩‍💻bc now")).toBe(false);
    expect(points("a👩‍💻bcd", "fix a👩‍💻bcd now")).toBe(true);
  });

  it("someone else's note always needs quotes", () => {
    const title = "Quarterly planning for the design team";
    expect(points(title, `Shorten ${title}`)).toBe(true);
    expect(points(title, `Shorten ${title}`, { own: false })).toBe(false);
    expect(points(title, `Shorten "${title}"`, { own: false })).toBe(true);
  });

  it.each(["「T」", "『T』", "《T》", "〈T〉", "“T”", '"T"', "「 T 」", "｢T｣", "＂T＂"])("quotes: %s", quoted => {
    expect(points("Trip", `change ${quoted.replace("T", "trip")} please`, { own: false })).toBe(true);
  });

  it.each([
    ["only part of the title", "會議紀錄", "改「會議」"],
    ["more than the title", "會議", "改「會議紀錄」"],
    ["more before it", "會議", "改「上週會議」"],
    ["quotes that don't match", "會議", "改「會議』"],
    ["quotes the wrong way round", "會議", "改「甲」會議「乙」"],
    ["between two quoted words", "Plan", 'swap "one" Plan "two"'],
    ["single quotes", "Plan", "change 'Plan'"],
  ])("not quoted: %s", (_what, title, question) => {
    expect(points(title, question, { own: false })).toBe(false);
  });

  it("a title that has quotes of its own", () => {
    expect(points("關於「甲」的筆記", "改「關於「甲」的筆記」", { own: false })).toBe(true);
    expect(points("甲", "改「關於「甲」的筆記」", { own: false, others: ["關於「甲」的筆記"] })).toBe(true);
  });

  it("two notes with one title: neither, however it is written; the open one still counts", () => {
    expect(points("Weekly report", "shorten Weekly report", { others: ["weekly  REPORT"] })).toBe(false);
    expect(points("Weekly report", 'shorten "Weekly report"', { others: ["Ｗeekly report"] })).toBe(false);
    expect(points("Weekly report", "shorten it", { others: ["Weekly report"], open: ID })).toBe(true);
  });

  it("a title inside a longer one that the question names, or inside a word", () => {
    expect(points("Weekly report", "shorten Weekly report May", { others: ["Weekly report May"] })).toBe(false);
    expect(points("Weekly report", "shorten Weekly report", { others: ["Weekly report May"] })).toBe(true);
    expect(points("notes", "shorten my notes")).toBe(false);
    expect(points("order", "reorder the list")).toBe(false);
  });

  it("no title, or one too long to look for", () => {
    expect(points("", 'change ""')).toBe(false);
    expect(points("  ", "change 「 」")).toBe(false);
    expect(points("a".repeat(1_001), `change "${"a".repeat(1_001)}"`)).toBe(false);
    expect(points("Weekly report", "shorten Weekly report", { others: ["\u0301".repeat(200_000)] })).toBe(true);
  });
});
