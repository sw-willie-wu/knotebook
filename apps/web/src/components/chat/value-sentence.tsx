import type { ReactNode } from "react";
import type { TFunction } from "i18next";
import { cleanStepValue } from "./step-text";

// The value is spliced in after translation, so nothing in it can be read as part of the template.
const SLOT = String.fromCharCode(0xe000);
const FSI = "\u2068";
const PDI = "\u2069";

export function translatedParts(t: (key: string, options?: Record<string, unknown>) => string, key: string, name: string, others?: Record<string, unknown>): string[] {
  return t(key, { ...others, [name]: SLOT }).split(SLOT);
}

export function plainValue(value: string): string {
  return `${FSI}${cleanStepValue(value)}${PDI}`;
}

/** The translated sentence with one value spliced in after translation, cleaned and in its own <bdi>. */
export function sentenceWithValue(t: TFunction, key: string, name: string, value: string, others?: Record<string, unknown>): ReactNode {
  const clean = cleanStepValue(value);
  return translatedParts(t, key, name, others).flatMap((part, i) => (i === 0 ? [part] : [<bdi key={i}>{clean}</bdi>, part]));
}

/** The same sentence as plain text, for a toast: the cleaned value between U+2068 and U+2069, the plain-text form of `<bdi>`. */
export function plainSentenceWithValue(t: TFunction, key: string, name: string, value: string): string {
  return translatedParts(t, key, name).join(plainValue(value));
}

/** A note title as sentences show it: cleaned, and the untitled placeholder when nothing is left. */
export function sentenceNoteTitle(title: string, t: TFunction): string {
  const clean = cleanStepValue(title);
  return clean.trim() === "" ? t("note.titlePlaceholder") : clean;
}
