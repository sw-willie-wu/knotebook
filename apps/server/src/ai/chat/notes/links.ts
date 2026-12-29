import { escapeLinkText, extractRefUuid, parseSiteNoteHref, resolveFromList, wikilinkHref, type SiteNotePath } from "@knotebook/shared";
import type { Db } from "../../../db/index.js";
import { visibleNoteTargets, type VisibleNoteTarget } from "../../../notes/editing/candidates.js";

type Range = readonly [start: number, end: number];
/** `text` null: the address itself is what shows. */
interface NoteLink { start: number; end: number; text: string | null; path: SiteNotePath; anchor: string }

// One level of brackets inside the label, for an image or a doubled `[[label]]`; a line break only when the paragraph goes on.
const LABEL = String.raw`(?:\\.|[^[\]\\\n]|\n(?![ \t]*\n)|\[(?:\\.|[^[\]\\\n])*\])*`;
const LINK_RE = new RegExp(String.raw`!?\[(${LABEL})\](\()[ \t]*(<[^<>\n]*>|[^\s()<>]*)(?:[ \t]+(?:"[^"\n]*"|'[^'\n]*'))?[ \t]*\)`, "g");
const UUID = "[0-9a-fA-F]{8}-(?:[0-9a-fA-F]{4}-){3}[0-9a-fA-F]{12}";
// U+2010-2012 and U+2212 are a model's `-`: after an id they mean the id goes on.
const NOT_ENDED = String.raw`(?![A-Za-z0-9_\-\u2010-\u2012\u2212])`;
const SLUG = String.raw`(?:[\p{L}\p{N}-]|%[0-9A-Fa-f]{2})+`;
const barePathRe = (siteOrigin: string) =>
  new RegExp(String.raw`(?:${siteOrigin.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")})?/(?:notes/${UUID}|n/[A-Za-z0-9-]{1,32}/${SLUG}|g/${UUID}/${SLUG})(?:[#?/][\w\-\u2011=&.%#?/]*)?${NOT_ENDED}`, "gu");

const IN_ADDRESS_RE = /[\p{L}\p{N}_/=?&#%.@~+\-\\]$/u;
const UNSPACED_RE = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]$/u;

const FENCE_RE = /^(?:[ \t]|>|[-*+][ \t]|\d{1,9}[.)][ \t])*(`{3,}|~{3,})([^\n]*)$/;
const BLOCK_START_RE = /^[ \t]*(?:[-*+>|]|\d{1,9}[.)]|#{1,6}[ \t])/;

/** Fenced blocks and inline code. Indented code isn't told apart: in a nested list the same spaces are ordinary text. */
function codeRanges(text: string): Range[] {
  const out: Range[] = [];
  const inline = (from: number, to: number): void => {
    const runs = [...text.slice(from, to).matchAll(/`+/g)].map(m => ({ at: from + m.index, length: m[0].length }));
    for (let i = 0; i < runs.length; i++) {
      const open = runs[i]!;
      if (text[open.at - 1] === "\\") continue;
      let close = i + 1;
      while (close < runs.length && runs[close]!.length !== open.length) close += 1;
      if (close === runs.length) continue;
      out.push([open.at, runs[close]!.at + open.length]);
      i = close;
    }
  };
  let fence: { mark: string; from: number } | null = null;
  let blockFrom = 0;
  let at = 0;
  for (const line of text.split("\n")) {
    const end = at + line.length;
    const m = FENCE_RE.exec(line);
    if (fence !== null) {
      if (m !== null && m[1]!.startsWith(fence.mark) && m[2]!.trim() === "") {
        out.push([fence.from, end]);
        fence = null;
        blockFrom = end;
      }
    } else if (m !== null && !(m[1]!.startsWith("`") && m[2]!.includes("`"))) {
      inline(blockFrom, at);
      fence = { mark: m[1]!, from: at };
    } else if (line.trim() === "" || BLOCK_START_RE.test(line)) {
      inline(blockFrom, at);
      blockFrom = at;
    }
    at = end + 1;
  }
  if (fence !== null) out.push([fence.from, text.length]);
  else inline(blockFrom, text.length);
  return out;
}

/** An address with a query or an anchor of another kind still names its note. */
function notePathOf(href: string, siteOrigin: string): Pick<NoteLink, "path" | "anchor"> | null {
  const parsed = parseSiteNoteHref(href.replace("#b\u2011", "#b-"), siteOrigin) ?? parseSiteNoteHref(href.replace(/[?#].*$/s, ""), siteOrigin);
  return parsed === null ? null : { path: parsed.path, anchor: parsed.anchorBlockId };
}

function bareStartAllowed(text: string, i: number, absolute: boolean): boolean {
  const before = text.slice(Math.max(0, i - 2), i);
  if (/=["']$/.test(before)) return false;
  if (!IN_ADDRESS_RE.test(before)) return true;
  // Text without spaces between words runs straight into the path; so does another site's address with such a host name.
  return UNSPACED_RE.test(before) && (absolute || !/\S*$/.exec(text.slice(Math.max(0, i - 300), i))![0].includes("://"));
}

export const mayLinkNotes = (text: string): boolean => /\/(?:notes|n|g)\//.test(text);

function findNoteLinks(text: string, siteOrigin: string): NoteLink[] {
  if (!mayLinkNotes(text)) return [];
  const code = codeRanges(text);
  // The ranges are in order and don't overlap; a whole note can have thousands of them, and as many links.
  const inCode = (i: number): boolean => {
    let lo = 0;
    let hi = code.length;
    while (lo < hi) {
      const mid = (lo + hi) >> 1;
      if (code[mid]![1] <= i) lo = mid + 1;
      else hi = mid;
    }
    return lo < code.length && code[lo]![0] <= i;
  };
  const out: NoteLink[] = [];
  const bareRe = barePathRe(siteOrigin);
  const bare = (from: number, to: number): void => {
    bareRe.lastIndex = from;
    for (let m = bareRe.exec(text); m !== null && m.index < to; m = bareRe.exec(text)) {
      const address = m[0].replace(/[.?/=&#%]+$/, "");
      const at = notePathOf(address.replace(/#b[-\u2011]$/, ""), siteOrigin) ?? notePathOf(/^.*?\/(?:notes\/[^#?/]*|[ng]\/[^#?/]*\/[^#?/]*)/.exec(address)![0], siteOrigin);
      if (at !== null && !inCode(m.index) && bareStartAllowed(text, m.index, !m[0].startsWith("/"))) out.push({ start: m.index, end: m.index + address.length, text: null, ...at });
    }
  };
  let from = 0;
  LINK_RE.lastIndex = 0;
  for (let m = LINK_RE.exec(text); m !== null; m = LINK_RE.exec(text)) {
    const label = m[1]!;
    const labelStart = m.index + m[0].indexOf("[") + 1;
    if (inCode(m.index) || inCode(labelStart + label.length)) {
      LINK_RE.lastIndex = m.index + 1;
      continue;
    }
    const at = notePathOf(m[3]!.replace(/^<|>$/g, ""), siteOrigin);
    bare(from, m.index);
    from = m.index + m[0].length;
    if (at === null) continue;
    const shown = label.replace(/^\[([^[\]]*)\]$/, "$1").trim();
    const address = shown.replace(/^`+|`+$/g, "").trim();
    out.push({ start: m.index, end: from, text: shown.replace(/\p{Cf}/gu, "") === "" || notePathOf(address, siteOrigin) !== null ? null : shown, ...at });
  }
  bare(from, text.length);
  return out;
}

const OPENING = "([{<【（〔「『《〈";
const CLOSING = ")]}>】）〕」』》〉";
const SEPARATORS = ",，、;；";
const STOPS = ".,;:!?。，、；：！？";
const isIn = (set: string, c: string | undefined): boolean => c !== undefined && c !== "" && set.includes(c);

/** Loops rather than patterns: a pattern anchored at the end tries a long run of spaces from each of its characters. */
function trimmedEnd(s: string, chars: string): string {
  let end = s.length;
  while (end > 0 && chars.includes(s[end - 1]!)) end -= 1;
  return s.slice(0, end);
}
function trimmedStart(s: string, chars: string): string {
  let start = 0;
  while (start < s.length && chars.includes(s[start]!)) start += 1;
  return s.slice(start);
}

const BLANKS = " \t";
const ONLY_MARKERS_RE = /^(?:[ \t]|>|[-*+](?=[ \t]|$)|\d{1,9}[.)](?=[ \t]|$)|#{1,6}(?=[ \t]|$)|\[[ xX]\])*$/;

/** `left` and `right` with the hole between them closed: brackets, quotes and emphasis around nothing go, and so do a separator and a space too many. `last`: nothing comes after `right`; otherwise a link does. */
function closeHole(left: string, right: string, last: boolean): [left: string, right: string] {
  const endsLine = (s: string): boolean => (s === "" ? last : s.startsWith("\n"));
  for (;;) {
    const mark = /(?:\*{1,3}|_{1,3}|~~|["'])$/.exec(left.slice(-3))?.[0];
    if (mark !== undefined && right.startsWith(mark)) {
      left = left.slice(0, -mark.length);
      right = right.slice(mark.length);
      continue;
    }
    const before = trimmedEnd(left, BLANKS + SEPARATORS);
    const after = trimmedStart(right, BLANKS + SEPARATORS);
    if (!isIn(OPENING, before.at(-1)) || !isIn(CLOSING, after[0])) break;
    left = before.slice(0, -1);
    right = after.slice(1);
  }
  let l = trimmedEnd(left, BLANKS);
  let r = trimmedStart(right, BLANKS);
  if (isIn(OPENING, l.at(-1)) && isIn(SEPARATORS, r[0])) r = trimmedStart(r.slice(1), BLANKS);
  else if (isIn(SEPARATORS, l.at(-1)) && (isIn(CLOSING + SEPARATORS, r[0]) || endsLine(r))) l = trimmedEnd(l.slice(0, -1), BLANKS);
  const lineStart = l.lastIndexOf("\n") + 1;
  // A marker left alone would be read as something else: `-` under a paragraph makes it a heading.
  if (ONLY_MARKERS_RE.test(l.slice(lineStart)) && endsLine(r.replace(/^[.。]/, ""))) {
    l = l.slice(0, lineStart);
    r = r.replace(/^[.。]?\n?/, "");
    return [l, (l === "" || l.endsWith("\n\n")) && r.startsWith("\n") ? r.slice(1) : r];
  }
  if (l === "" || l.endsWith("\n")) return [left, r];
  if (endsLine(r) || isIn(CLOSING + STOPS, r[0]) || isIn(OPENING, l.at(-1))) return [l, r];
  return left.length > l.length && right.length > r.length ? [`${l} `, r] : [left, right];
}

/** A replacement of null leaves no trace of the address. */
function replaceLinks(text: string, links: readonly NoteLink[], replacement: (link: NoteLink) => string | null): string {
  let out = "";
  let from = 0;
  let hole = false;
  const append = (piece: string, last = false): void => {
    if (!hole) {
      out += piece;
      return;
    }
    const [l, r] = closeHole(out, piece, last);
    out = l + r;
    hole = false;
  };
  for (const [i, link] of links.entries()) {
    let { start, end } = link;
    const next = replacement(link);
    // `[/notes/…]` and `</notes/…>` are links written wrong; their brackets aren't text.
    const pair = `${text[start - 1] ?? ""}${text[end] ?? ""}`;
    if (next !== null && next !== text.slice(start, end) && link.text === null && start - 1 >= from && end < (links[i + 1]?.start ?? text.length + 1) && (pair === "[]" || pair === "<>") && text[end + 1] !== "(") {
      start -= 1;
      end += 1;
    }
    const piece = text.slice(from, start);
    // Several addresses in one pair of brackets make one hole.
    if (!(hole && trimmedStart(piece, BLANKS + SEPARATORS) === "" && next === null)) append(piece);
    if (next === null) hole = true;
    else append(next);
    from = end;
  }
  append(text.slice(from), true);
  return out;
}

const lineOf = (text: string, i: number): string => text.slice(text.lastIndexOf("\n", i - 1) + 1, i);

/** What the text is for: the draft a person is shown, or the note created in this group, null for the person's own space. */
export type NoteLinksFor = "draft" | { groupId: string | null };

/**
 * Links to notes the person can't read now, or that don't exist, lose the link and keep their text; a bare address goes altogether. A block that isn't there isn't looked for: the link still opens the note.
 * Nothing in the result tells an unreadable note from a missing one. Code stays as written.
 * In the note, a bare address of a readable note gets its title, but in a group only for that group's notes; the address of another one goes as if the note were missing. A draft has the address and no title, because its text is stored before the person has chosen where the note goes.
 */
export async function withCheckedNoteLinks(db: Db, userId: string, text: string, siteOrigin: string, use: NoteLinksFor): Promise<string> {
  const links = findNoteLinks(text, siteOrigin);
  if (links.length === 0) return text;
  const ids = links.map(l => (l.path.kind === "ref" ? (extractRefUuid(l.path.ref) ?? "") : null));
  // A `/n/` or `/g/` address has no id to ask for.
  const targets = await visibleNoteTargets(db, userId, ids.includes(null) ? undefined : [...new Set(ids as string[])]);
  return withTargets(text, links, targets, use);
}

function withTargets(text: string, links: readonly NoteLink[], targets: readonly VisibleNoteTarget[], use: NoteLinksFor): string {
  return replaceLinks(text, links, link => {
    const target = resolveFromList(link.path, targets);
    const source = text.slice(link.start, link.end);
    if (target === null) return link.text;
    if (link.text !== null) return source;
    const href = wikilinkHref(target.id, link.anchor);
    // Not the address alone: next to other text it would no longer be found when the note is created.
    if (use === "draft") return source.includes("](") ? `[${href}](${href})` : source;
    if (use.groupId !== null && target.groupId !== use.groupId.toLowerCase()) return null;
    const title = escapeLinkText(target.title.replace(/\s+/g, " ").trim());
    // An unescaped bar would end the table cell.
    return `[${(/^[ \t]*\|/.test(lineOf(text, link.start)) ? title.replaceAll("|", "\\|") : title) || href}](${href})`;
  });
}

/** The notes a text links to, apart from those whose address itself is what shows. */
export interface ExistingNoteLinks { linked: Set<string>; bare: Set<string> }

function targetKey(path: SiteNotePath): string {
  if (path.kind === "ref") return extractRefUuid(path.ref) ?? path.ref;
  return `${path.kind}/${path.kind === "n" ? path.handle : path.groupId}/${path.slug}`;
}

/** `ids`: notes linked from parts that `text` shows in another form. */
export function existingNoteLinks(text: string, siteOrigin: string, ids: readonly string[]): ExistingNoteLinks {
  const out: ExistingNoteLinks = { linked: new Set(ids.map(id => id.toLowerCase())), bare: new Set() };
  for (const link of findNoteLinks(text, siteOrigin)) out[link.text === null ? "bare" : "linked"].add(targetKey(link.path));
  return out;
}

/**
 * The same as `withCheckedNoteLinks` for a text that changes a note: only links that `isNew` accepts are looked at, and those to a note that the note already linked to stay as written, since someone else may have put them there.
 * A bare address stays only where the note showed a bare one too; otherwise it would be a way around the rule for a group's notes. `targets`: all notes the person can read now.
 */
export function withCheckedNewNoteLinks(text: string, siteOrigin: string, o: { targets: readonly VisibleNoteTarget[]; groupId: string | null; existing: ExistingNoteLinks; isNew(start: number, end: number): boolean }): string {
  const links = findNoteLinks(text, siteOrigin).filter(({ start, end, text: shown, path }) => {
    const key = targetKey(path);
    return o.isNew(start, end) && !o.existing.bare.has(key) && !(shown !== null && o.existing.linked.has(key));
  });
  return links.length === 0 ? text : withTargets(text, links, o.targets, { groupId: o.groupId });
}
