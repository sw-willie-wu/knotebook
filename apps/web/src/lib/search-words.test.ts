import { describe, expect, it } from "vitest";
import { lowerPlaceWords, lowerSearchWords, titleScore } from "./search-words";

describe("lowerSearchWords", () => {
  it("lowercases, and leaves out operators and excluded words", () => {
    expect(lowerSearchWords('+Rig intitle:Plan "Two Words" -Old filetype:pdf').sort()).toEqual(["plan", "rig", "two words"]);
  });
  it("nothing for text the server would refuse", () => {
    expect(lowerSearchWords("-old")).toEqual([]);
  });
});

describe("titleScore", () => {
  it.each([
    ["Rig plan", "rig density", true], // either word is enough
    ["Rig plan", "+density rig", false],
    ["Rig plan", "rig -plan", false],
    ["Rig plan", "intitle:plan", true],
    ["Rig plan", "+density OR plan", true],
    ["Rig plan", '"rig plan"', true],
    ["Rig plan", "filetype:pdf rig", false],
    ["Rig plan", "-plan", false],
  ])("%j, %j -> %s", (title, text, matches) => {
    expect(titleScore(title, text) > 0).toBe(matches);
  });
  it("text the server would refuse is looked for as it stands", () => {
    const long = "How to set up the CI pipeline for a new repo";
    expect(titleScore(long, long)).toBeGreaterThan(0);
    expect(titleScore("-draft plan", "-draft")).toBeGreaterThan(0);
  });

  it("counts the words the title has", () => {
    expect(["Rig plan notes", "Rig notes", "Notes"].map((title) => titleScore(title, "rig plan"))).toEqual([2, 1, 0]);
  });
});

describe("lowerPlaceWords", () => {
  it.each([
    ["Vitamin b", ["vitamin"]],
    ["水 土", ["水", "土"]], // nothing but single characters: each is enough
    ["+b vitamin", ["b", "vitamin"]],
    ["intitle:nothing vitamin", ["vitamin"]],
    ["rig -old", ["rig"]],
    ["-old", []],
  ])("%j -> %j", (text, words) => {
    expect(lowerPlaceWords(text)).toEqual(words);
  });
});
