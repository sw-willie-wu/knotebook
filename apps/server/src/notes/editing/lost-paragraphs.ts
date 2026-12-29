// These scripts put no spaces between words (Hangul puts particles on them), so pairs of neighbouring characters stand in for words.
const UNSPACED = "\\p{Script=Han}\\p{Script=Hiragana}\\p{Script=Katakana}ー\\p{Script=Hangul}\\p{Script=Thai}\\p{Script=Lao}\\p{Script=Khmer}\\p{Script=Myanmar}";
const RUN = new RegExp(`[${UNSPACED}]+|(?:(?![${UNSPACED}])[\\p{L}\\p{M}\\p{N}])+`, "gu");
const STARTS_UNSPACED = new RegExp(`^[${UNSPACED}]`, "u");

const HEADING_LINE = /^\s*#{1,6}\s/;
const COLUMN_TAG = /^\s*<\/?div\b[^>]*>\s*$/i;
/** An image's caption often repeats the text around it; only its address tells whether it is still there. */
const IMAGE_CAPTION = /!\[[^\]\n]*\]/g;
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;

/** Reworded text keeps about this much of its words; below it, what is shared is chance. */
const KEPT_SHARE = 0.3;

function terms(text: string): Set<string> {
  const found = new Set<string>();
  for (const [run] of text.replace(IMAGE_CAPTION, "").normalize("NFKC").toLowerCase().matchAll(RUN)) {
    if (!STARTS_UNSPACED.test(run)) {
      // Shorter words are in nearly every text.
      if (run.length > 3 || /\p{N}/u.test(run)) found.add(run);
      continue;
    }
    const chars = Array.from(run);
    for (let i = 1; i < chars.length; i++) found.add(chars[i - 1]! + chars[i]!);
  }
  return found;
}

/** Without headings. A list is one paragraph, also with blank lines between its items. */
function paragraphs(markdown: string): string[] {
  const out: string[] = [];
  let afterList = false;
  for (const part of markdown.split(/\n(?:[^\S\n]*\n)+/)) {
    const text = part.split("\n").filter(l => l.trim() !== "" && !HEADING_LINE.test(l) && !COLUMN_TAG.test(l)).join("\n").trim();
    const list = LIST_ITEM.test(text);
    if (text !== "") {
      if (list && afterList) out[out.length - 1] += `\n${text}`;
      else out.push(text);
    }
    afterList = list;
  }
  return out;
}

/** Of the smaller of the two: a summary can't hold most of the words of a long text. */
const isKept = (shared: number, a: number, b: number): boolean => shared >= KEPT_SHARE * Math.min(a, b);

function sharesWords(a: ReadonlySet<string>, b: ReadonlySet<string>): boolean {
  let shared = 0;
  for (const t of a) if (b.has(t)) shared += 1;
  return isKept(shared, a.size, b.size);
}

/**
 * The paragraphs of `before` of which almost nothing is left in `after` or `elsewhere`, unless `after` has as many paragraphs that
 * come from nowhere in `before`: those may be the same ones in other words, or a translation.
 */
export function lostParagraphs(before: string, after: string, elsewhere: readonly string[] = []): string[] {
  const old = paragraphs(before).map(text => ({ text, terms: terms(text) })).filter(p => p.terms.size > 0);
  const left = [after, ...elsewhere].map(terms);
  const lost = old.filter(p => !left.some(t => t.size > 0 && sharesWords(p.terms, t)));
  if (lost.length === 0) return [];

  const holders = new Map<string, number[]>();
  old.forEach((p, i) => p.terms.forEach(t => (holders.get(t)?.push(i) ?? holders.set(t, [i]))));
  const comesFromOne = (own: ReadonlySet<string>): boolean => {
    const shared = new Map<number, number>();
    for (const t of own) for (const i of holders.get(t) ?? []) shared.set(i, (shared.get(i) ?? 0) + 1);
    return [...shared].some(([i, n]) => isKept(n, own.size, old[i]!.terms.size));
  };
  const own = paragraphs(after).map(terms).filter(t => t.size > 0 && !comesFromOne(t));
  return lost.length > own.length ? lost.map(p => p.text) : [];
}
