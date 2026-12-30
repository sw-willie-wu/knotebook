import { SEARCH_TERMS_MAX } from "./note-search.js";

export const SEARCH_FILE_TYPES_MAX = 8;

export interface SearchWord {
  text: string;
  titleOnly?: true;
}

export interface SearchQuery {
  /** Every group must be met; one word of a group is enough. */
  groups: SearchWord[][];
  /** Words that don't have to be there: they only move a result up and are highlighted. None of them is in `groups` too. */
  ranking: SearchWord[];
  excluded: SearchWord[];
  /** Lower-case extensions without the dot; any one is enough. */
  fileTypes: string[];
  excludedFileTypes: string[];
}

export type SearchSyntaxProblem = "empty" | "too_many" | "only_excluded";
export type ParsedSearch = { ok: true; query: SearchQuery } | { ok: false; reason: SearchSyntaxProblem };

// Phone keyboards turn a typed " into one of the curly ones, and Chinese input methods type the full-width forms. The corner
// brackets of Chinese text are left alone: names have them.
const QUOTE = /["\u201c\u201d\uff02]/;
const OPERATOR = /^(intitle|filetype)[:\uff1a](?=[^\s|])/i;
// A second "-" is left alone so that command-line flags such as `--force` can be searched for.
const EXCLUDE = /^[-\uff0d](?=[^\s|\-\uff0d])/;
const REQUIRE = /^[+\uff0b](?=[^\s|+\uff0b])/;
// Unlike "|" only when it stands alone: titles are often written with it, as in `A\uff5cB`.
const WIDE_OR = "\uff5c";

/** Such a word is in nearly every text. */
export const isSingleCharacter = (text: string): boolean => Array.from(text).length === 1;

const keyOf = (w: SearchWord): string => `${w.titleOnly ? "t" : "a"}:${w.text.toLowerCase()}`;
const groupKeyOf = (g: readonly SearchWord[]): string => JSON.stringify(g.map(keyOf).sort());

interface Token {
  text: string;
  exclude: boolean;
  require: boolean;
  field: "intitle" | "filetype" | null;
  /** The operator as typed, colon included. */
  typed: string;
}

/** Null stands for an OR between its two neighbours. */
function tokenize(q: string): Array<Token | null> {
  const out: Array<Token | null> = [];
  let i = 0;
  let afterSpace = true;
  while (i < q.length) {
    if (/\s/u.test(q[i]!)) {
      afterSpace = true;
      i += 1;
      continue;
    }
    if (q[i] === "|") {
      out.push(null);
      afterSpace = false;
      i += 1;
      continue;
    }
    const start = i;
    const exclude = afterSpace && EXCLUDE.test(q.slice(i));
    const require = afterSpace && REQUIRE.test(q.slice(i));
    if (exclude || require) i += 1;
    const op = afterSpace ? OPERATOR.exec(q.slice(i)) : null;
    if (op) i += op[0].length;
    afterSpace = false;
    let text = "";
    const quoted = QUOTE.test(q[i]!);
    if (quoted) {
      i += 1;
      while (i < q.length && !QUOTE.test(q[i]!)) text += q[i++];
      i += 1;
    } else {
      while (i < q.length && !/[\s|]/u.test(q[i]!) && !QUOTE.test(q[i]!)) text += q[i++];
    }
    const whole = q.slice(start, i);
    if (!quoted && (whole === "OR" || whole === WIDE_OR)) out.push(null);
    else if (text.trim() !== "") out.push({ text, exclude, require, field: op ? (op[1]!.toLowerCase() as "intitle" | "filetype") : null, typed: op?.[0] ?? "" });
  }
  return out;
}

/** Words joined by OR; a word on its own is a clause of one. */
interface Clause {
  words: SearchWord[];
  required: boolean;
}

function addWord(list: SearchWord[], w: SearchWord): void {
  if (!list.some(x => keyOf(x) === keyOf(w))) list.push(w);
}

function withoutRepeats(groups: readonly SearchWord[][]): SearchWord[][] {
  const seen = new Set<string>();
  return groups.filter(g => {
    const key = groupKeyOf(g);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

function requirementsOf(clauses: readonly Clause[]): Pick<SearchQuery, "groups" | "ranking"> {
  const isTitled = (c: Clause) => c.words.some(w => w.titleOnly === true);
  const groups = clauses.filter(c => c.required || isTitled(c)).map(c => c.words);
  const plain = clauses.filter(c => !c.required && !isTitled(c));
  const long: SearchWord[] = [];
  for (const w of plain.flatMap(c => c.words)) if (!isSingleCharacter(w.text)) addWord(long, w);
  let ranking = plain.flatMap(c => c.words);
  if (!clauses.some(c => c.required)) {
    if (long.length > 0) {
      groups.push(long);
      ranking = ranking.filter(w => isSingleCharacter(w.text));
    } else if (groups.length === 0) {
      // Nothing but single characters: each on its own would match nearly everything.
      groups.push(...plain.map(c => c.words));
      ranking = [];
    }
  }
  const elsewhere = new Set(groups.flat().map(keyOf));
  const rest: SearchWord[] = [];
  for (const w of ranking) if (!elsewhere.has(keyOf(w))) addWord(rest, w);
  return { groups: withoutRepeats(groups), ranking: rest };
}

/**
 * One of the words is enough, unless some have a leading `+`: those must all be there, and the plain ones then only rank.
 * `"…"` is one literal phrase, a leading `-` excludes, and `intitle:` and `filetype:` narrow. `OR` or `|` makes one of its
 * two neighbours enough where both would be needed. Anything else, including `http://…`, is an ordinary word.
 * `requireAll` reads every word as if it had a `+`.
 */
export function parseSearchQuery(q: string, { requireAll = false }: { requireAll?: boolean } = {}): ParsedSearch {
  const query: SearchQuery = { groups: [], ranking: [], excluded: [], fileTypes: [], excludedFileTypes: [] };
  const clauses: Clause[] = [];
  let open: Clause | null = null;
  let joining = false;
  for (const t of tokenize(q)) {
    if (t === null) {
      joining = open !== null;
      continue;
    }
    if (t.field === "filetype") {
      const ext = t.text.trim().replace(/^\.+/, "").toLowerCase();
      if (ext !== "") {
        const list = t.exclude ? query.excludedFileTypes : query.fileTypes;
        if (!list.includes(ext)) list.push(ext);
        open = null;
        joining = false;
        continue;
      }
    }
    const word: SearchWord = t.field === "filetype" ? { text: `${t.typed}${t.text}` } : { text: t.text, ...(t.field === "intitle" ? { titleOnly: true as const } : {}) };
    if (t.exclude) {
      addWord(query.excluded, word);
      open = null;
    } else if (joining && open !== null) {
      addWord(open.words, word);
      open.required ||= t.require;
    } else {
      open = { words: [word], required: requireAll || t.require };
      clauses.push(open);
    }
    joining = false;
  }
  Object.assign(query, requirementsOf(clauses));

  const { groups, excluded, fileTypes, excludedFileTypes } = query;
  if (groups.length === 0 && fileTypes.length === 0) {
    if (excluded.length > 0 || excludedFileTypes.length > 0) return { ok: false, reason: "only_excluded" };
    // Only quotes or operators: searched for as they are, so that `"` itself can be found.
    const literal = q.trim();
    if (literal === "") return { ok: false, reason: "empty" };
    groups.push([{ text: literal }]);
  }
  const words = groups.reduce((n, g) => n + g.length, query.ranking.length + excluded.length);
  if (words > SEARCH_TERMS_MAX || fileTypes.length + excludedFileTypes.length > SEARCH_FILE_TYPES_MAX) return { ok: false, reason: "too_many" };
  return { ok: true, query };
}

/** For highlighting and the jump into a note. */
export function searchWordsOf(q: SearchQuery): string[] {
  const out = new Map<string, string>();
  for (const w of [...q.groups.flat(), ...q.ranking]) if (!out.has(w.text.toLowerCase())) out.set(w.text.toLowerCase(), w.text);
  return [...out.values()];
}

/** Equal for two spellings of one search; not meant to be read back. */
export function searchQueryKey(q: SearchQuery): string {
  return JSON.stringify([q.groups.map(groupKeyOf).sort(), q.ranking.map(keyOf).sort(), q.excluded.map(keyOf).sort(), [...q.fileTypes].sort(), [...q.excludedFileTypes].sort()]);
}
