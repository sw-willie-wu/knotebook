import { describe, expect, it } from "vitest";
import { parseSearchQuery, searchQueryKey, searchWordsOf, type SearchQuery } from "./search-syntax.js";

const q = (s: string): SearchQuery => {
  const r = parseSearchQuery(s);
  if (!r.ok) throw new Error(`${s}: ${r.reason}`);
  return r.query;
};
const problem = (s: string) => {
  const r = parseSearchQuery(s);
  return r.ok ? null : r.reason;
};
/** `title:` marks a word looked for in titles only. */
const names = (ws: SearchQuery["excluded"]) => ws.map(w => (w.titleOnly ? `title:${w.text}` : w.text));
const groups = (s: string) => q(s).groups.map(names);
const excluded = (s: string) => names(q(s).excluded);
/** What must be met, then the words that only rank. */
const parts = (s: string) => [groups(s), names(q(s).ranking)];

describe("words and phrases", () => {
  it("whitespace, the ideographic space included, separates words of which one is enough", () => {
    expect(parts("鑽井 泥漿　比重\tmud")).toEqual([[["鑽井", "泥漿", "比重", "mud"]], []]);
  });
  it("a phrase keeps its inner whitespace, and an unclosed quote runs to the end", () => {
    expect(groups('"release  notes" 2026')).toEqual([["release  notes", "2026"]]);
    expect(groups('mud "drill rig')).toEqual([["mud", "drill rig"]]);
    expect(groups('ab"b c"de')).toEqual([["ab", "b c", "de"]]);
  });
  it("curly quotes mean the same as straight ones, in any mix", () => {
    expect(groups("“drill rig” mud")).toEqual([["drill rig", "mud"]]);
    expect(groups('”drill rig" mud')).toEqual([["drill rig", "mud"]]);
  });
  it("everything inside quotes is literal", () => {
    expect(q('"a OR b" "-c" "+c" "filetype:pdf" "intitle:x" "d|e"')).toEqual({
      groups: [[{ text: "a OR b" }, { text: "-c" }, { text: "+c" }, { text: "filetype:pdf" }, { text: "intitle:x" }, { text: "d|e" }]],
      ranking: [], excluded: [], fileTypes: [], excludedFileTypes: [],
    });
    expect(groups('mud "OR" rig')).toEqual([["mud", "OR", "rig"]]);
  });
  it("a repeated word or group counts once, whatever its case", () => {
    expect(groups("Deploy deploy DEPLOY")).toEqual([["Deploy"]]);
    expect(groups("+a OR +b +B OR +A")).toEqual([["a", "b"]]);
    expect(groups("a OR A")).toEqual([["a"]]);
    expect(groups("mud intitle:mud")).toEqual([["title:mud"], ["mud"]]);
    expect(parts("+mud Mud rig RIG")).toEqual([[["mud"]], ["rig"]]);
  });
});

describe("+", () => {
  it("words that have it must all be there, and the plain ones then only rank", () => {
    expect(parts("+mud +rig")).toEqual([[["mud"], ["rig"]], []]);
    expect(parts('+mud gravel +"drill rig" sand')).toEqual([[["mud"], ["drill rig"]], ["gravel", "sand"]]);
    expect(parts("+水 mud")).toEqual([[["水"]], ["mud"]]);
  });
  it("inside a word, alone, or doubled is ordinary text", () => {
    expect(groups("C++ a+b ++i")).toEqual([["C++", "a+b", "++i"]]);
    expect(groups("mud + rig")).toEqual([["mud", "rig"]]);
    expect(q("mud + rig").ranking).toEqual([{ text: "+" }]);
    expect(groups('"mud"+rig')).toEqual([["mud", "+rig"]]);
    expect(groups("+")).toEqual([["+"]]);
  });
  it("changes nothing for intitle: and filetype:, which are needed anyway", () => {
    expect(q("+intitle:mud +filetype:pdf")).toEqual({ groups: [[{ text: "mud", titleOnly: true }]], ranking: [], excluded: [], fileTypes: ["pdf"], excludedFileTypes: [] });
  });
});

describe("requireAll", () => {
  const all = (s: string) => parseSearchQuery(s, { requireAll: true });
  it("reads every word as if it had a +", () => {
    for (const [plain, plus] of [["mud rig", "+mud +rig"], ["水 mud", "+水 +mud"], ['"drill rig" mud OR sand', '+"drill rig" +mud OR +sand'], ["mud -rig intitle:a filetype:pdf", "+mud -rig intitle:a filetype:pdf"]] as const) {
      expect(all(plain), plain).toEqual(parseSearchQuery(plus));
    }
    expect(all("mud +rig")).toEqual(all("+mud rig"));
  });
});

describe("single characters", () => {
  it("beside other words only rank", () => {
    expect(parts("水 泥漿")).toEqual([[["泥漿"]], ["水"]]);
    expect(parts("水 OR 泥漿")).toEqual([[["泥漿"]], ["水"]]);
    expect(parts("intitle:計畫 水")).toEqual([[["title:計畫"]], ["水"]]);
    expect(parts("😀 mud")).toEqual([[["mud"]], ["😀"]]);
  });
  it("alone are searched for, and several must all be there unless joined by OR", () => {
    expect(parts("水")).toEqual([[["水"]], []]);
    expect(parts("filetype:pdf 水 -土")).toEqual([[["水"]], []]);
    expect(parts("水 土")).toEqual([[["水"], ["土"]], []]);
    expect(parts("水 OR 土")).toEqual([[["水", "土"]], []]);
  });
});

describe("OR", () => {
  it("joins only the words next to it, where both would be needed", () => {
    expect(groups("+aa OR bb +cc")).toEqual([["aa", "bb"], ["cc"]]);
    expect(groups("+cc aa OR +bb")).toEqual([["cc"], ["aa", "bb"]]);
    expect(groups("+aa OR bb OR cc")).toEqual([["aa", "bb", "cc"]]);
    expect(groups('"a b" OR intitle:c')).toEqual([["a b", "title:c"]]);
  });
  it("changes nothing between plain words", () => {
    expect(q("aa OR bb cc")).toEqual(q("aa bb cc"));
  });
  it("| does the same, with or without spaces", () => {
    expect(groups("+aa | bb +cc")).toEqual([["aa", "bb"], ["cc"]]);
    expect(groups("+aa|bb|cc +dd")).toEqual([["aa", "bb", "cc"], ["dd"]]);
  });
  it("is ignored at the start and the end, doubled, and beside an exclusion or a file type", () => {
    expect(groups("OR +aa")).toEqual([["aa"]]);
    expect(groups("+aa OR")).toEqual([["aa"]]);
    expect(groups("+aa OR | bb")).toEqual([["aa", "bb"]]);
    expect(q("+aa OR -bb +cc")).toMatchObject({ groups: [[{ text: "aa" }], [{ text: "cc" }]], excluded: [{ text: "bb" }] });
    expect(q("+aa OR filetype:pdf OR +bb")).toMatchObject({ groups: [[{ text: "aa" }], [{ text: "bb" }]], fileTypes: ["pdf"] });
  });
  it("lower-case or, and OR inside a word, are ordinary text", () => {
    expect(groups("aa or bb")).toEqual([["aa", "or", "bb"]]);
    expect(groups("ORDER xOR")).toEqual([["ORDER", "xOR"]]);
  });
});

describe("exclusion", () => {
  it("a minus after whitespace or at the start excludes the word or phrase it touches", () => {
    expect(excluded('mud -draft -"old plan"')).toEqual(["draft", "old plan"]);
    expect(excluded("-draft mud")).toEqual(["draft"]);
    expect(excluded("mud -intitle:draft")).toEqual(["title:draft"]);
    expect(excluded("mud -OR")).toEqual(["OR"]);
  });
  it("a minus inside a word, alone, or doubled is ordinary text", () => {
    expect(groups("covid-19")).toEqual([["covid-19"]]);
    expect(parts("mud - rig")).toEqual([[["mud", "rig"]], ["-"]]);
    expect(groups("--force")).toEqual([["--force"]]);
    expect(groups('"mud"-b')).toEqual([["mud", "-b"]]);
  });
});

describe("intitle: and filetype:", () => {
  it("take the word or phrase right after them, whatever their case", () => {
    expect(groups('INTITLE:mud intitle:"drill rig"')).toEqual([["title:mud"], ["title:drill rig"]]);
    expect(q("FileType:PDF filetype:.docx filetype:pdf -filetype:XLSX mud")).toEqual({
      groups: [[{ text: "mud" }]], ranking: [], excluded: [], fileTypes: ["pdf", "docx"], excludedFileTypes: ["xlsx"],
    });
  });
  it("with nothing after them are ordinary text", () => {
    expect(groups("intitle: mud")).toEqual([["intitle:", "mud"]]);
    expect(groups("filetype:. mud")).toEqual([["filetype:.", "mud"]]);
  });
  it("other prefixes and web addresses are ordinary text", () => {
    expect(groups("re: http://a-b site:x")).toEqual([["re:", "http://a-b", "site:x"]]);
    expect(groups("myintitle:x")).toEqual([["myintitle:x"]]);
  });
});

describe("full-width forms, as Chinese input methods type them", () => {
  it("mean the same as the plain ones where those have a meaning", () => {
    for (const [wide, plain] of [
      ["＋泥漿 比重", "+泥漿 比重"],
      ["泥漿 －草稿", "泥漿 -草稿"],
      ["＋泥漿 ｜ 比重 ＋鑽井", "+泥漿 | 比重 +鑽井"],
      ["intitle：計畫 filetype：pdf", "intitle:計畫 filetype:pdf"],
      ["泥漿 －intitle：草稿 －filetype：PDF", "泥漿 -intitle:草稿 -filetype:pdf"],
      ["＋＂鑽井 泥漿＂　比重", '+"鑽井 泥漿" 比重'],
      ["＋“鑽井 泥漿”　－＂舊 計畫＂", '+"鑽井 泥漿" -"舊 計畫"'],
    ] as const) expect(parseSearchQuery(wide), wide).toEqual(parseSearchQuery(plain));
    expect(groups("＋泥漿 ｜ 比重")).toEqual([["泥漿", "比重"]]);
  });
  it("are ordinary text inside a word, alone, doubled or in quotes", () => {
    expect(groups("計畫｜草稿 泥漿＋比重 一月－三月")).toEqual([["計畫｜草稿", "泥漿＋比重", "一月－三月"]]);
    expect(groups("計畫｜ ｜草稿")).toEqual([["計畫｜", "｜草稿"]]);
    expect(parts("泥漿 ＋ 比重 －")).toEqual([[["泥漿", "比重"]], ["＋", "－"]]);
    expect(groups("＋＋ii －－force +＋ii -－force")).toEqual([["＋＋ii", "－－force", "+＋ii", "-－force"]]);
    expect(groups("＂｜＂ ＂＋泥漿＂ 泥漿")).toEqual([["＋泥漿", "泥漿"]]);
    expect(groups("｜")).toEqual([["｜"]]);
    expect(groups("intitle： filetype：.")).toEqual([["intitle：", "filetype：."]]);
  });
  it("other Chinese punctuation is ordinary text", () => {
    expect(groups("「泥漿」 《鑽井》 主題：泥漿 泥漿，比重 —草稿 ——草稿")).toEqual([["「泥漿」", "《鑽井》", "主題：泥漿", "泥漿，比重", "—草稿", "——草稿"]]);
  });
});

describe("what can't be searched", () => {
  it("nothing at all", () => {
    expect(problem("")).toBe("empty");
    expect(problem(" 　")).toBe("empty");
  });
  it("only exclusions", () => {
    expect(problem("-draft")).toBe("only_excluded");
    expect(problem("-filetype:pdf")).toBe("only_excluded");
    expect(q("filetype:pdf -draft").excluded).toEqual([{ text: "draft" }]);
  });
  it("only quotes, or only an operator, is searched for as it is", () => {
    expect(groups('"')).toEqual([['"']]);
    expect(groups('""')).toEqual([['""']]);
    expect(groups("OR")).toEqual([["OR"]]);
    expect(groups("|")).toEqual([["|"]]);
  });
  it("at most 8 words, exclusions included, and separately 8 file types", () => {
    expect(problem("a b c d e f g h")).toBeNull();
    expect(problem("a b c d e f g h i")).toBe("too_many");
    expect(problem("+a OR b OR c OR d e f g h -i")).toBe("too_many");
    expect(problem("mud a b c d e f g h")).toBe("too_many");
    expect(problem("a a a a a a a a a b")).toBeNull();
    const types = ["a", "b", "c", "d", "e", "f", "g", "h"].map(x => `filetype:${x}`).join(" ");
    expect(problem(`1 2 3 4 5 6 7 8 ${types}`)).toBeNull();
    expect(problem(`${types} -filetype:i`)).toBe("too_many");
  });
});

describe("searchWordsOf and searchQueryKey", () => {
  it("lists every word looked for once, without the excluded ones", () => {
    expect(searchWordsOf(q("Mud OR rig intitle:mud 水 -draft filetype:pdf")).sort()).toEqual(["mud", "rig", "水"]);
  });
  it("the key ignores case and order but not meaning", () => {
    const key = (s: string) => searchQueryKey(q(s));
    expect(key("Mud rig")).toBe(key("RIG  mud"));
    expect(new Set(["mud rig", "+mud rig", "mud +rig", "+mud +rig", "mud -rig", "mud intitle:rig", '"mud rig"', "mud filetype:rig", "mud -filetype:rig"].map(key)).size).toBe(9);
    expect(key("+mud OR rig")).toBe(key("mud rig"));
  });
});
