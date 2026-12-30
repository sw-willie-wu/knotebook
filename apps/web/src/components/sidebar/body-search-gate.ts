/** Counted in code points (a CJK character is 1). */
export const BODY_SEARCH_MIN_CHARS = 2;
export const BODY_SEARCH_DEBOUNCE_MS = 300;

export type BodyGate = "off" | "tooShort" | "search";

/** The text the server would refuse for other reasons still gives "search": telling which needs the syntax parser, which the lazy results have. */
export function bodySearchGate(raw: string): BodyGate {
  const q = raw.trim();
  if (q === "") return "off";
  return Array.from(q).length < BODY_SEARCH_MIN_CHARS ? "tooShort" : "search";
}
