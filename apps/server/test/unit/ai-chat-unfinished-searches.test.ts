import { describe, expect, it } from "vitest";
import type { SearchGroupKind } from "@knotebook/shared";
import { createFoundFiles } from "../../src/ai/chat/found-files.js";
import { closingAfterUnfinished, unfinishedSearchMessage } from "../../src/ai/chat/strings.js";
import type { FoundFile } from "../../src/ai/chat/tools.js";
import { createUnfinishedSearches } from "../../src/ai/chat/unfinished-searches.js";
import { SEARCH_AGAIN, SEARCH_FILE_AGAIN, SEARCH_RATE_LIMITED_MESSAGE, unfinishedMessage } from "../../src/mcp/tools/search-notes.js";
import { INTERNAL_MESSAGE } from "../../src/mcp/tool-result.js";

const FILE = "33333333-3333-4333-8333-33333333333b";

describe("what a question's searches left unfinished", () => {
  const ALL: SearchGroupKind[] = ["note", "attachment", "library"];
  /** The kinds left after these searches of every kind, each given as its query and what it didn't finish. */
  const after = (...searches: Array<[string, ...SearchGroupKind[]]>) => {
    const s = createUnfinishedSearches();
    for (const [query, ...unfinished] of searches) s.add({ query, finished: ALL.filter(k => !unfinished.includes(k)), unfinished });
    return s.kinds();
  };

  it("only the kinds that weren't finished, in a fixed order", () => {
    expect(after(["plan"])).toEqual([]);
    expect(after(["plan", "library", "note"])).toEqual(["note", "library"]);
    expect(after(["plan", "library"], ["budget", "attachment"])).toEqual(["attachment", "library"]);
  });

  it("the same search finished later settles it, kind by kind", () => {
    expect(after(["plan", "attachment", "library"], ["plan", "library"])).toEqual(["library"]);
    expect(after(["plan", "library"], ["plan"])).toEqual([]);
    expect(after(["plan budget", "library"], ["Budget  PLAN"])).toEqual([]);
    expect(after(["plan"], ["plan", "library"])).toEqual(["library"]);
  });

  it("another search doesn't: other or more words, a sign, a file type", () => {
    for (const other of ["budget", "plan budget", "+plan +budget", "intitle:plan", "plan filetype:pdf", "plan -draft"]) expect(after(["plan", "library"], [other]), other).toEqual(["library"]);
  });

  it("nor does a search in which the kind wasn't searched", () => {
    const s = createUnfinishedSearches();
    s.add({ query: "plan", finished: [], unfinished: ["library"] });
    s.add({ query: "plan", finished: ["note"], unfinished: [] });
    expect(s.kinds()).toEqual(["library"]);
  });

  it("one file is settled by the same search of that file, not by a search of every file or of another one", () => {
    const s = createUnfinishedSearches();
    s.add({ query: "plan", fileId: FILE, finished: [], unfinished: ["library"] });
    s.add({ query: "plan", finished: ALL, unfinished: [] });
    s.add({ query: "plan", fileId: FILE.replace("3", "4"), finished: ["library"], unfinished: [] });
    s.add({ query: "plan", fileId: FILE, cursor: "next", finished: ["library"], unfinished: [] });
    expect(s.kinds()).toEqual(["library"]);
    s.add({ query: "plan", fileId: FILE.toUpperCase(), finished: ["library"], unfinished: [] });
    expect(s.kinds()).toEqual([]);
    s.add({ query: "plan", finished: [], unfinished: ["library"] });
    s.add({ query: "plan", fileId: FILE, finished: ["library"], unfinished: [] });
    expect(s.kinds()).toEqual(["library"]);
  });

  it("one file of a kind not known yet counts for both, until the same search says which or finishes", () => {
    const s = createUnfinishedSearches();
    const add = (finished: SearchGroupKind[], unfinished: SearchGroupKind[]) => s.add({ query: "plan", fileId: FILE, finished, unfinished });
    add([], ["attachment", "library"]);
    expect(s.kinds()).toEqual(["attachment", "library"]);
    add([], ["library"]);
    expect(s.kinds()).toEqual(["library"]);
    add([], ["attachment", "library"]);
    add(["library"], []);
    expect(s.kinds()).toEqual([]);
  });

  it("counts the unfinished searches, settled or not", () => {
    const s = createUnfinishedSearches();
    s.add({ query: "plan", finished: ALL, unfinished: [] });
    expect(s.times()).toBe(0);
    s.add({ query: "plan", finished: [], unfinished: ALL });
    s.add({ query: "plan", finished: ALL, unfinished: [] });
    expect(s.times()).toBe(1);
  });
});

describe("what the model is told of it", () => {
  const TELL = "Begin your answer by telling the user what was not fully searched. Don't say that nothing matches, and don't give a fact about something else as the answer.";
  const ofKinds = unfinishedMessage([{ kind: "library", group: null }], false);

  it("the first time: the search tool's own message, and what to say if no later search finishes", () => {
    expect(ofKinds.endsWith(SEARCH_AGAIN)).toBe(true);
    expect(unfinishedSearchMessage(ofKinds, false)).toBe(`${ofKinds} If no later search finishes: ${TELL}`);
  });

  it.each([["every kind", ofKinds, SEARCH_AGAIN], ["one file", `This file was not fully searched. ${SEARCH_FILE_AGAIN}`, SEARCH_FILE_AGAIN]])("the second time, for a search of %s: not to search again", (_name, message, end) => {
    const told = unfinishedSearchMessage(message, true);
    expect(told).toBe(`${message.replace(end, "")}Don't search again for this question: another search isn't likely to finish either. Use the results you have. ${TELL}`);
    expect(told).not.toMatch(/search again,|send the same call again/);
  });

  it("a search that didn't run gets the same endings, without the advice to try again the second time", () => {
    expect(unfinishedSearchMessage(SEARCH_RATE_LIMITED_MESSAGE, false)).toBe(`${SEARCH_RATE_LIMITED_MESSAGE} If no later search finishes: ${TELL}`);
    expect(unfinishedSearchMessage(SEARCH_RATE_LIMITED_MESSAGE, true)).toBe(`Too many searches right now. Don't search again for this question: another search isn't likely to finish either. Use the results you have. ${TELL}`);
    expect(unfinishedSearchMessage(INTERNAL_MESSAGE, true)).toBe(`${INTERNAL_MESSAGE} Don't search again for this question: another search isn't likely to finish either. Use the results you have. ${TELL}`);
  });

  it("the closing message names the kinds, and is unchanged when there are none", () => {
    expect(closingAfterUnfinished("Answer now.", ["attachment", "library"])).toBe(`Not fully searched for this question: attachments, library files. ${TELL} Answer now.`);
    expect(closingAfterUnfinished("Answer now.", [])).toBe("Answer now.");
  });
});

describe("a found file's id in the wrong field", () => {
  const NOTE = "22222222-2222-4222-8222-22222222222a";
  const OTHER = "44444444-4444-4444-8444-44444444444c";
  const LONE = "55555555-5555-4555-8555-55555555555d";
  const CITED = "66666666-6666-4666-8666-66666666666e";
  const files = createFoundFiles();
  files.add([
    { id: FILE, source: "attachment", name: "a.pdf", noteId: NOTE },
    { id: CITED, source: "library", name: "b.pdf", noteId: NOTE },
    { id: LONE, source: "library", name: "c.pdf" },
  ] satisfies FoundFile[]);
  const corrected = (args: unknown, listed: string[] = []) => files.corrected(args, new Set(listed));

  it.each([
    ["an attachment as a library file", { space_item_id: FILE, section_id: "p2" }, { upload_id: FILE, note_id: NOTE, section_id: "p2" }],
    ["the same with another note", { space_item_id: FILE, note_id: OTHER }, { upload_id: FILE, note_id: NOTE }],
    ["an attachment in both fields", { space_item_id: FILE, upload_id: FILE, note_id: NOTE }, { upload_id: FILE, note_id: NOTE }],
    ["an attachment beside an empty field", { space_item_id: "", upload_id: FILE, note_id: NOTE }, { upload_id: FILE, note_id: NOTE }],
    ["an address in capitals", { space_item_id: `/api/uploads/${FILE.toUpperCase()}` }, { upload_id: FILE, note_id: NOTE }],
    ["an attachment without its note", { upload_id: FILE }, { upload_id: FILE, note_id: NOTE }],
    ["a library file as an attachment", { upload_id: CITED, note_id: OTHER }, { space_item_id: CITED, note_id: NOTE }],
    ["a library file no note cites", { upload_id: LONE, note_id: OTHER }, { space_item_id: LONE }],
  ])("%s", (_name, args, expected) => {
    expect(corrected(args)).toEqual(expected);
  });

  it("a file of the conversation's references is read without a note", () => {
    expect(corrected({ upload_id: CITED, note_id: NOTE }, [CITED])).toEqual({ space_item_id: CITED });
    const right = { space_item_id: CITED };
    expect(corrected(right, [CITED])).toBe(right);
  });

  it("anything else is left as it was given", () => {
    for (const args of [{ upload_id: FILE, note_id: OTHER }, { space_item_id: CITED, note_id: OTHER }, { space_item_id: OTHER }, { upload_id: FILE, space_item_id: CITED }, { note_id: FILE }, { space_item_id: 5 }, {}, null, "x", [FILE]]) expect(corrected(args)).toBe(args);
  });
});
