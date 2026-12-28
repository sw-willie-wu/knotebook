import { describe, expect, it } from "vitest";
import { questionNamesGroup, resolveAskedPlace, type MemberGroup } from "../../src/ai/chat/notes/place.js";

describe("questionNamesGroup", () => {
  it.each<[string, string, string]>([
    ["between spaces and a comma", "AI", "Put it in AI, please"],
    ["at both ends of the question", "AI", "AI"],
    ["next to Han", "AI", "放到AI群組"],
    ["in CJK brackets", "AI", "放到「AI」"],
    ["next to kana, the long vowel mark included", "AI", "ーAIに入れて"],
    ["Han inside a sentence", "研發", "整理後放到研發"],
    ["Han next to Latin", "研發", "放到研發team"],
    ["kana ending in the long vowel mark, next to Latin", "サーバー", "サーバーteamへ"],
    ["katakana next to Latin", "チーム", "xチームx"],
    ["Thai next to Latin", "ทีมขาย", "xทีมขายx"],
    ["Lao next to Latin", "ທີມ", "xທີມx"],
    ["Khmer next to Latin", "ក្រុម", "xក្រុមx"],
    ["Myanmar next to Latin", "အဖွဲ့", "xအဖွဲ့x"],
    ["another case", "Design Team", "for the DESIGN team"],
    ["full-width letters in the question", "AI", "放到 ＡＩ"],
    ["full-width letters in the name", "ＡＩ", "in AI"],
    ["an ideographic space for a space", "Design Team", "Design　Team"],
    ["a decomposed accent", "Café", "in Cafe\u0301 please"],
    ["spaces around the name", " AI ", "in AI"],
    ["a later occurrence, after one inside a word", "AI", "explain it in AI"],
    ["an occurrence that overlaps one inside a word", "ops ops", "xops ops ops"],
    ["the same word in the name's own spelling", "IT", "put it in IT"],
    ["a short name in lower case that is no such word", "AI", "放到 ai 群組"],
    ["two characters", "HR", "HR"],
    ["a name with regular expression characters", "C++ (core)", "in C++ (core), please"],
    ["a name that begins and ends with symbols, next to letters", "[ops]", "x[ops]x"],
  ])("named: %s", (_what, name, question) => {
    expect(questionNamesGroup(question, name, [name])).toBe(true);
  });

  it.each<[string, string, string]>([
    ["absent", "Sales", "make a note of this"],
    ["at the end of a word", "main", "the domain"],
    ["inside a word", "AI", "the main point"],
    ["inside another word", "AI", "explain this"],
    ["at the start of a word", "Dev", "development"],
    ["followed by a digit", "AI", "AI2"],
    ["after a digit", "AI", "2AI"],
    ["followed by _", "AI", "AI_notes"],
    ["after _", "AI", "my_AI"],
    ["a name of digits inside a number", "2026", "in 12026"],
    ["Cyrillic inside a word", "мир", "мировой"],
    ["Hangul with a particle", "영업", "영업팀에"],
    ["an accent that has no composed form", "AX", "AX\u0303"],
    ["a vowel sign after the last letter", "दस", "दसा"],
    ["a name that ends in a vowel sign, inside a word", "सेवा", "सेवाएं"],
    ["a soft hyphen after it", "Dev", "Dev\u00ADelopment"],
    ["a joiner after it", "می", "می\u200Cخواهم"],
    ["a letter outside the BMP before it", "AI", "\u{10428}AI"],
    ["a letter outside the BMP after it", "AI", "AI\u{10428}"],
    ["a pronoun spelled like the name", "IT", "Make a note of it"],
    ["the word for a note itself", "筆記", "寫一篇筆記"],
    ["a pronoun when lower-casing changes the length", "IT", "İ: put it in IT"],
    ["a pronoun that then stands where a longer word has the name's spelling", "IT", "İİİİİ it WAIT"],
    ["one character", "研", "放到研"],
    ["one character between spaces", "A", "in A please"],
    ["one full-width character", "Ａ", "in A please"],
    ["one emoji of several code points", "👩‍💻", "thanks 👩‍💻"],
    ["a dot in the name is only a dot", "a.i", "axi"],
    ["different spacing", "Design Team", "DesignTeam"],
  ])("not named: %s", (_what, name, question) => {
    expect(questionNamesGroup(question, name, [name])).toBe(false);
  });
});

describe("questionNamesGroup with a longer name among the person's groups", () => {
  it.each<[string, string, string[], string, boolean]>([
    ["only the longer name", "Sales", ["Sales EU"], "put it in Sales EU", false],
    ["the longer name itself", "Sales EU", ["Sales"], "put it in Sales EU", true],
    ["only the longer name, in Chinese", "研發", ["研發二部"], "放到研發二部", false],
    ["the shorter name alone", "研發", ["研發二部"], "放到研發", true],
    ["both names, the longer one first", "Sales", ["Sales EU"], "from Sales EU to Sales", true],
    ["both names, the shorter one first", "研發", ["研發二部"], "研發和研發二部", true],
    ["the shorter name at the start, the longer one ending in it", "Sales", ["EU Sales"], "Sales numbers", true],
    ["at the end of the longer name", "Sales", ["EU Sales"], "in EU Sales", false],
    ["twice in the longer name", "Sales", ["Sales to Sales"], "in Sales to Sales", false],
    ["full-width letters and another case", "sales", ["ＳＡＬＥＳ ＥＵ"], "in Sales eu", false],
    ["full-width letters and another case, both names", "ＳＡＬＥＳ", ["sales eu"], "SALES EU and sales", true],
    ["a longer name that is as short as this one before normalizing", "(株)営業", ["㈱営業部"], "㈱営業部へ", false],
    ["the longer name as the start of a longer word", "Sales", ["Sales EU"], "in Sales Europe", false],
    ["the longer name over a line break", "Sales", ["Sales EU"], "in Sales\nEU", false],
    ["partly overlapping names, the first", "Sales EU", ["EU Team"], "in Sales EU Team", true],
    ["partly overlapping names, the second", "EU Team", ["Sales EU"], "in Sales EU Team", true],
    ["a longer name that isn't in the question", "Sales", ["Sales EU"], "in Sales", true],
  ])("%s", (_what, name, others, question, named) => {
    expect(questionNamesGroup(question, name, [name, ...others])).toBe(named);
  });
});

describe("resolveAskedPlace", () => {
  const g = (id: string, name: string, canCreate = true): MemberGroup => ({ id, name, canCreate });
  const GROUPS = [g("1", "AI"), g("2", "Design Team"), g("3", "Readers", false), g("4", "Twin"), g("5", "ｔｗｉｎ")];
  const UNKNOWN = { place: { kind: "unknown" }, groupId: null };

  it("no group asked for is the person's own space, also when the question names one", () => {
    expect(resolveAskedPlace(GROUPS, null, "in AI")).toEqual({ place: { kind: "own" }, groupId: null });
  });

  it.each(["AI", "ai", " ＡＩ　"])("finds the group by its name written as %j", asked => {
    expect(resolveAskedPlace(GROUPS, asked, "in AI")).toEqual({ place: { kind: "group", canCreate: true, named: true }, groupId: "1" });
  });

  it("the model's word is not the question's: a group only the model names isn't named", () => {
    expect(resolveAskedPlace(GROUPS, "AI", "explain the main point")).toEqual({ place: { kind: "group", canCreate: true, named: false }, groupId: "1" });
    expect(resolveAskedPlace(GROUPS, "Design Team", "in AI")).toEqual({ place: { kind: "group", canCreate: true, named: false }, groupId: "2" });
  });

  it("a group without the right to create is found but not suggested", () => {
    expect(resolveAskedPlace(GROUPS, "Readers", "in Readers")).toEqual({ place: { kind: "group", canCreate: false, named: true }, groupId: null });
  });

  it.each(["Twin", "twin", "Nobody", "Design", "AI group", "", "  "])("no group or several with the name %j: unknown", asked => {
    expect(resolveAskedPlace(GROUPS, asked, `in ${asked}`)).toEqual(UNKNOWN);
  });

  it("an argument of more than 1,000 characters is unknown", () => {
    expect(resolveAskedPlace(GROUPS, "AI".padEnd(1_000), "in AI")).toMatchObject({ groupId: "1" });
    expect(resolveAskedPlace(GROUPS, "AI".padEnd(1_001), "in AI")).toEqual(UNKNOWN);
  });

  it("a longer name counts also for a group the person can't create in", () => {
    const groups = [g("1", "Sales"), g("2", "Sales EU", false)];
    expect(resolveAskedPlace(groups, "Sales", "put it in Sales EU")).toEqual({ place: { kind: "group", canCreate: true, named: false }, groupId: "1" });
    expect(resolveAskedPlace(groups, "Sales", "put it in Sales, not Sales EU")).toEqual({ place: { kind: "group", canCreate: true, named: true }, groupId: "1" });
  });

  it("two groups with one name are unknown also when only one can be created in", () => {
    expect(resolveAskedPlace([g("1", "Ops", false), g("2", "Ops")], "Ops", "in Ops")).toEqual(UNKNOWN);
  });
});
