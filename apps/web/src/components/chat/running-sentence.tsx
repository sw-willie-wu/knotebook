import type { ReactNode } from "react";
import { singleLineTitle } from "./relative-title";
import { cleanStepValue } from "./step-text";
import { plainValue, translatedParts } from "./value-sentence";

type Translate = (key: string, options?: Record<string, unknown>) => string;
type Piece = string | { value: string };

// Same cut as the server's conversation title: never half of a surrogate pair.
const NAME_MAX = 200;

function cutName(s: string): string {
  if (s.length <= NAME_MAX) return s;
  const code = s.charCodeAt(NAME_MAX - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? NAME_MAX - 1 : NAME_MAX);
}

/** The first candidate with text on one line, cut as a conversation title is; "" when none has any. */
export function runningName(...candidates: (string | null)[]): string {
  for (const candidate of candidates) {
    const line = singleLineTitle(candidate, "");
    if (line !== "") return cutName(line);
  }
  return "";
}

function around(t: Translate, key: string, name: string, inner: Piece[]): Piece[] {
  return translatedParts(t, key, name).flatMap((part, i) => (i === 0 ? [part] : [...inner, part]));
}

/** One usable name uses the single-conversation sentence, so at limit 1 the box and the server's refusal read alike; with none, only the limit is named. */
function pieces(t: Translate, language: string, names: readonly string[]): Piece[] {
  const usable = names.filter((name) => cleanStepValue(name).trim() !== "");
  if (usable.length === 0) return [t("errors.chat_answering_limit")];
  if (usable.length === 1) return around(t, "chat.input.busyIn", "title", [{ value: usable[0]! }]);
  // Each name in its own brackets, so a name holding the list's own "and" or "、" still reads as one.
  const list = new Intl.ListFormat(language, { type: "conjunction" })
    .formatToParts(usable)
    .flatMap((part): Piece[] => (part.type === "element" ? around(t, "chat.input.titleInList", "title", [{ value: part.value }]) : [part.value]));
  return around(t, "chat.input.atLimit", "titles", list);
}

/** Names the running conversations; each name is cleaned and in its own <bdi>. */
export function runningSentence(t: Translate, language: string, names: readonly string[]): ReactNode {
  return pieces(t, language, names).map((piece, i) => (typeof piece === "string" ? piece : <bdi key={i}>{cleanStepValue(piece.value)}</bdi>));
}

/** The same sentence as plain text, each name between U+2068 and U+2069. */
export function plainRunningSentence(t: Translate, language: string, names: readonly string[]): string {
  return pieces(t, language, names)
    .map((piece) => (typeof piece === "string" ? piece : plainValue(piece.value)))
    .join("");
}
