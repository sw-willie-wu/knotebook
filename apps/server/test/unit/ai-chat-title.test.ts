import { describe, expect, it } from "vitest";
import { normalizeConversationTitle } from "../../src/ai/chat/title.js";

describe("normalizeConversationTitle", () => {
  it("trims, and keeps what is inside", () => {
    expect(normalizeConversationTitle("  Trip plan \t")).toBe("Trip plan");
    expect(normalizeConversationTitle("a  b")).toBe("a  b");
    expect(normalizeConversationTitle("x")).toBe("x");
  });

  it("refuses an empty title, also one that is only white space", () => {
    expect(normalizeConversationTitle("")).toBeNull();
    expect(normalizeConversationTitle(" \t ")).toBeNull();
  });

  it("counts UTF-16 code units after trimming: 200 pass, 201 don't", () => {
    expect(normalizeConversationTitle("a".repeat(200))).toBe("a".repeat(200));
    expect(normalizeConversationTitle(`  ${"a".repeat(200)}  `)).toBe("a".repeat(200));
    expect(normalizeConversationTitle("a".repeat(201))).toBeNull();
  });

  it("counts a character outside the BMP as two units", () => {
    const pair = "\u{1F600}";
    expect(normalizeConversationTitle(`${"a".repeat(198)}${pair}`)).toBe(`${"a".repeat(198)}${pair}`);
    expect(normalizeConversationTitle(`${"a".repeat(199)}${pair}`)).toBeNull();
  });

  it("refuses NUL and an unpaired surrogate", () => {
    expect(normalizeConversationTitle("a\u0000b")).toBeNull();
    expect(normalizeConversationTitle("a\ud83db")).toBeNull();
    expect(normalizeConversationTitle("a\ude00")).toBeNull();
  });

  it.each([
    ["CR", "\r"],
    ["LF", "\n"],
    ["VT", "\v"],
    ["FF", "\f"],
    ["NEL", "\u0085"],
    ["LS", "\u2028"],
    ["PS", "\u2029"],
  ])("refuses a %s inside the title", (_name, ch) => {
    expect(normalizeConversationTitle(`a${ch}b`)).toBeNull();
  });
});
