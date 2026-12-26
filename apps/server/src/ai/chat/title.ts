import { hasUnstorableChar } from "../../oauth/storable.js";

export const TITLE_MAX = 200;

// The characters the web app flattens to a space when it shows a title. Only a rename refuses them: the automatic title, cut from the question, can hold them.
const LINE_BREAK_RE = /[\r\n\v\f\u0085\u2028\u2029]/;

/** Counted in UTF-16 code units, as the automatic title is cut; returns null for a title the rename route refuses. */
export function normalizeConversationTitle(raw: string): string | null {
  const title = raw.trim();
  if (title.length === 0 || title.length > TITLE_MAX) return null;
  if (hasUnstorableChar(title) || LINE_BREAK_RE.test(title)) return null;
  return title;
}
