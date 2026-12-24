import { INSTRUCTION_MAX_CODE_POINTS, PERSONAL_AI_ACTION_NAME_MAX } from "@knotebook/shared";
import { describe, expect, it } from "vitest";
import { checkInstructFields } from "../../src/ai/instruct.js";
import { normalizePersonalAiActionInstruction, normalizePersonalAiActionName } from "../../src/ai/personal-actions.js";

const acceptedInputs = [
  "  e\u0301 \n",
  "a".repeat(INSTRUCTION_MAX_CODE_POINTS),
  "\u{1F600}".repeat(INSTRUCTION_MAX_CODE_POINTS),
  "a\tb\nc\r\nd",
  "a\u202Eb\u2066c\u2069",
  "\u3000translate to English\u3000",
];

function acceptInstruction(raw: string): string {
  const r = normalizePersonalAiActionInstruction(raw);
  expect(r.ok).toBe(true);
  if (!r.ok) throw new Error("unreachable");
  return r.instruction;
}

describe("normalizePersonalAiActionName", () => {
  it("name is trimmed and NFC-normalised", () => {
    expect(normalizePersonalAiActionName(" Cafe\u0301 ")).toEqual({ ok: true, name: "Caf\u00e9" });
  });

  it("name of 40 code points is accepted, 41 refused; an emoji counts as one", () => {
    expect(normalizePersonalAiActionName("a".repeat(PERSONAL_AI_ACTION_NAME_MAX)).ok).toBe(true);
    expect(normalizePersonalAiActionName("a".repeat(PERSONAL_AI_ACTION_NAME_MAX + 1)).ok).toBe(false);
    expect(normalizePersonalAiActionName("\u{1F600}".repeat(PERSONAL_AI_ACTION_NAME_MAX)).ok).toBe(true);
    expect(normalizePersonalAiActionName("\u{1F600}".repeat(PERSONAL_AI_ACTION_NAME_MAX + 1)).ok).toBe(false);
  });

  it("name length is counted after NFC", () => {
    const r = normalizePersonalAiActionName("e\u0301".repeat(PERSONAL_AI_ACTION_NAME_MAX));
    expect(r).toEqual({ ok: true, name: "\u00e9".repeat(PERSONAL_AI_ACTION_NAME_MAX) });
  });

  it("name that NFC lengthens past 40 is refused", () => {
    expect(normalizePersonalAiActionName("\u0958".repeat(PERSONAL_AI_ACTION_NAME_MAX))).toEqual({ ok: false });
  });

  it.each([
    ["C0", "a\u0001b"],
    ["tab", "a\tb"],
    ["DEL", "a\u007Fb"],
    ["C1", "a\u0085b"],
    ["line separator", "a\u2028b"],
    ["paragraph separator", "a\u2029b"],
    ["bidi embedding", "a\u202Ab"],
    ["bidi override", "a\u202Eb"],
    ["bidi isolate", "a\u2066b"],
    ["bidi isolate pop", "a\u2069b"],
  ])("name with a %s control is refused", (_label, raw) => {
    expect(normalizePersonalAiActionName(raw)).toEqual({ ok: false });
  });

  it("name with NUL or a lone surrogate is refused", () => {
    expect(normalizePersonalAiActionName("a\u0000b")).toEqual({ ok: false });
    expect(normalizePersonalAiActionName("a\uD800b")).toEqual({ ok: false });
  });

  it("whitespace-only name is refused", () => {
    expect(normalizePersonalAiActionName("")).toEqual({ ok: false });
    expect(normalizePersonalAiActionName(" \t\n\u3000 ")).toEqual({ ok: false });
  });
});

describe("normalizePersonalAiActionInstruction", () => {
  it("instruction is trimmed and not normalised", () => {
    expect(acceptInstruction("  e\u0301 \n")).toBe("e\u0301");
  });

  it("instruction of 500 code points is accepted, 501 refused", () => {
    expect(normalizePersonalAiActionInstruction("\u{1F600}".repeat(INSTRUCTION_MAX_CODE_POINTS)).ok).toBe(true);
    acceptInstruction("a".repeat(INSTRUCTION_MAX_CODE_POINTS));
    expect(normalizePersonalAiActionInstruction("a".repeat(INSTRUCTION_MAX_CODE_POINTS + 1))).toEqual({ ok: false });
    expect(normalizePersonalAiActionInstruction("\u{1F600}".repeat(INSTRUCTION_MAX_CODE_POINTS + 1))).toEqual({ ok: false });
  });

  it("instruction keeps tab, LF and CR", () => {
    expect(acceptInstruction("a\tb\nc\r\nd")).toBe("a\tb\nc\r\nd");
  });

  it.each([
    ["C0", "a\u0001b"],
    ["VT", "a\u000Bb"],
    ["FF", "a\u000Cb"],
    ["ESC", "a\u001Bb"],
    ["DEL", "a\u007Fb"],
    ["C1", "a\u0085b"],
    ["last C1", "a\u009Fb"],
  ])("instruction with another %s control is refused", (_label, raw) => {
    expect(normalizePersonalAiActionInstruction(raw)).toEqual({ ok: false });
  });

  it("instruction may contain bidi controls", () => {
    expect(acceptInstruction("a\u202Eb\u2066c\u2069")).toBe("a\u202Eb\u2066c\u2069");
  });

  it("instruction with NUL or a lone surrogate is refused", () => {
    expect(normalizePersonalAiActionInstruction("a\u0000b")).toEqual({ ok: false });
    expect(normalizePersonalAiActionInstruction("a\uDC00b")).toEqual({ ok: false });
  });

  it("whitespace-only instruction is refused", () => {
    expect(normalizePersonalAiActionInstruction("")).toEqual({ ok: false });
    expect(normalizePersonalAiActionInstruction(" \t\r\n ")).toEqual({ ok: false });
  });

  it("every accepted instruction passes checkInstructFields unchanged", () => {
    for (const raw of acceptedInputs) {
      const stored = acceptInstruction(raw);
      expect(checkInstructFields(true, stored, undefined)).toEqual({ ok: true, instruct: { instruction: stored } });
    }
  });
});
