import { describe, expect, it } from "vitest";
import { lostParagraphs } from "../../src/notes/editing/lost-paragraphs.js";

const GOAL = "我們希望今年可以種出很多菜，然後大家都開心。去年因為雨太多，葉菜類常常爛掉，所以今年會先把排水弄好。";
const SHARE = "菜園的收成會分給參加的住戶，剩下的送到樓下的共享冰箱。";
const BORROW = "填好借用單，交給管理室。每次最多借三天。";
const section = (...parts: string[]) => ["## 目標", ...parts].join("\n\n");
const IMAGE = (id: string, caption = "場地照") => `![${caption}](/api/uploads/${id})`;
const [ONE, TWO] = ["4a0fa188-95b6-4295-a94f-4fb709384b63", "c28edf2b-377c-426b-a4d4-f84eb1f49deb"];

const EN = ["The garden enters its third year with 26 households taking part.", "Harvested vegetables are shared between members, and leftovers go to the fridge downstairs.", "Children must always be accompanied by an adult near the tools."];

describe("paragraphs that are gone", () => {
  it.each<[string, string, string, string[]]>([
    ["one sentence written in the place of two paragraphs", section(GOAL, SHARE), section("本年度期盼二十六戶住戶共享豐收。"), [GOAL, SHARE]],
    ["one dropped, the other reworded", section(GOAL, SHARE), section("今年希望種出更多蔬菜。去年雨太多，葉菜類常爛掉，因此先改善排水。"), [SHARE]],
    ["one dropped, the other made a list", section(BORROW, SHARE), section("- 填寫借用單，交給管理室\n- 每次最多借用三天"), [SHARE]],
    ["the list says much more than the paragraph, also with blank lines in it", section(BORROW, SHARE), section("- 至管理室索取表格，填寫器材名稱與預計歸還日期\n\n- 借用單交給管理室，經審核通過後方可領取器材\n\n- 每次最多借三天，逾期須說明原因並承擔相應責任"), [SHARE]],
    ["English: common short words don't count", EN.join("\n\n"), `${EN[0]}\n\n${EN[2]}`, [EN[1]!]],
    ["a whole list", section(GOAL, "- 手推車兩台\n- 舊鐵鏟"), section(GOAL), ["- 手推車兩台\n- 舊鐵鏟"]],
    ["an image whose caption is still in the text", section("起飛前先拍一張場地照。", IMAGE(ONE)), section("起飛前先拍一張場地照。"), [IMAGE(ONE)]],
    ["one of two images", section(IMAGE(ONE), IMAGE(TWO)), section(IMAGE(TWO)), [IMAGE(ONE)]],
  ])("%s", (_what, before, after, lost) => {
    expect(lostParagraphs(before, after)).toEqual(lost);
  });
});

describe("nothing is gone", () => {
  it.each<[string, string, string]>([
    ["unchanged", section(GOAL, SHARE), section(GOAL, SHARE)],
    ["two paragraphs joined", section(GOAL, SHARE), section(GOAL + SHARE)],
    ["summed up with something of each", section(GOAL, SHARE), section("今年希望種出很多菜，先把排水弄好；收成分給參加的住戶，剩下的放共享冰箱。")],
    ["every paragraph in other words", section(GOAL, SHARE), section("本計畫旨在提升蔬菜產量。", "成果由社區成員均分。")],
    ["a translation", EN.join("\n\n"), section("菜園進入第三年。", "收成由成員分享。", "孩童須有大人陪同。")],
    ["the only paragraph written anew", section(GOAL), section("本年度期盼豐收。")],
    ["an item taken off a list", section("- 手推車兩台\n- 舊鐵鏟\n- 灑水壺五個"), section("- 手推車兩台\n- 灑水壺五個")],
    ["headings and column wrappers only", '## 比較\n\n<div data-kb-columns style="display:flex;gap:16px">\n<div data-kb-column style="flex:1">\n\n### 河岸場地\n\n風大，早上飛比較好。\n\n### 停車空間\n\n</div>\n</div>', "## 地點\n\n風大，早上飛比較好。"],
    ["text without a word to go by", section("OK", "——", GOAL), section(GOAL)],
    ["an image with a new caption", section(GOAL, IMAGE(ONE)), section(GOAL, IMAGE(ONE, "整地前的樣子"))],
  ])("%s", (_what, before, after) => {
    expect(lostParagraphs(before, after)).toEqual([]);
  });

  it("text that is put elsewhere is moved", () => {
    expect(lostParagraphs(section(GOAL, SHARE), section(GOAL))).toEqual([SHARE]);
    expect(lostParagraphs(section(GOAL, SHARE), section(GOAL), ["x", SHARE])).toEqual([]);
  });
});
