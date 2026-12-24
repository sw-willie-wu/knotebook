import { codePointLength, INSTRUCTION_MAX_CODE_POINTS, PERSONAL_AI_ACTION_NAME_MAX } from "@knotebook/shared";
import { CONTROL_CHAR_RE } from "../folders/names.js";
import { hasUnstorableChar } from "../oauth/storable.js";

/** Tab, LF and CR stay allowed: a saved instruction is multi-line text, and bidi controls are legitimate in RTL text. */
const INSTRUCTION_CONTROL_CHAR_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F-\u009F]/u;

export function normalizePersonalAiActionName(raw: string): { ok: true; name: string } | { ok: false } {
  if (hasUnstorableChar(raw)) return { ok: false };
  const trimmed = raw.trim();
  if (CONTROL_CHAR_RE.test(trimmed)) return { ok: false };
  // NFC can lengthen a string, so it has to run before the length is counted.
  const name = trimmed.normalize("NFC");
  const length = codePointLength(name);
  if (length < 1 || length > PERSONAL_AI_ACTION_NAME_MAX) return { ok: false };
  return { ok: true, name };
}

export function normalizePersonalAiActionInstruction(raw: string): { ok: true; instruction: string } | { ok: false } {
  if (hasUnstorableChar(raw)) return { ok: false };
  // Trimmed the way checkInstructFields trims, so the stored text is what Instruct will use unchanged.
  const instruction = raw.trim();
  if (INSTRUCTION_CONTROL_CHAR_RE.test(instruction)) return { ok: false };
  const length = codePointLength(instruction);
  if (length < 1 || length > INSTRUCTION_MAX_CODE_POINTS) return { ok: false };
  return { ok: true, instruction };
}
