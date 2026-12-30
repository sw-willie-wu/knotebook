import { isSingleCharacter, parseSearchQuery, searchWordsOf, type SearchWord } from "@knotebook/shared";

// Apart from `search-match.ts`, which the main bundle has: the syntax parser belongs to lazy code.

/** The lowercased words a search looks for: not the excluded ones, and without `+`, `intitle:` and the like. */
export function lowerSearchWords(text: string): string[] {
  const parsed = parseSearchQuery(text);
  return parsed.ok ? searchWordsOf(parsed.query).map((w) => w.toLowerCase()) : [];
}

/** The lowercased words that make a passage a hit. Must match the server's `placeWordsOf`. */
export function lowerPlaceWords(text: string): string[] {
  const parsed = parseSearchQuery(text);
  if (!parsed.ok) return [];
  const { groups, ranking } = parsed.query;
  const words = [...groups.flat(), ...ranking.filter((w) => !isSingleCharacter(w.text))].filter((w) => w.titleOnly !== true);
  return [...new Set(words.map((w) => w.text.toLowerCase()))];
}

/** How well a title alone meets the search; 0 when it doesn't. */
export function titleScore(title: string, text: string): number {
  const lower = title.toLowerCase();
  const parsed = parseSearchQuery(text);
  // The titles are at hand, so text the server would refuse can still name one.
  if (!parsed.ok) return lower.includes(text.trim().toLowerCase()) ? 1 : 0;
  const { groups, excluded, fileTypes } = parsed.query;
  const has = (w: SearchWord) => lower.includes(w.text.toLowerCase());
  if (fileTypes.length > 0 || !groups.every((g) => g.some(has)) || excluded.some(has)) return 0;
  return searchWordsOf(parsed.query).filter((w) => lower.includes(w.toLowerCase())).length;
}
