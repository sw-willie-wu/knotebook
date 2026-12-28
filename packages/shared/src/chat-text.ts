import { UUID_RE } from "./note-markdown.js";
import { parseSiteNoteHref, wikilinkHref } from "./site-link.js";

export type ChatTextSegment = { kind: "text"; text: string } | { kind: "link"; text: string; href: string; bare: boolean };

interface SourcedSegment {
  segment: ChatTextSegment;
  source: string;
}

const NB_HYPHEN = "\u2011";
const NOTES_PREFIX = "/notes/";
const UUID_LENGTH = 36;
const ANCHOR_MAX = 64;

// `[[X]](url)` first, so the outer brackets of a doubled label are not shown; X and a plain label hold no brackets.
export const MARKDOWN_LINK_RE = /\[\[([^[\]\n]*)\]\]\(([^()\s]*)\)|\[([^[\]\n]*)\]\(([^()\s]*)\)/g;

// A bare path counts only after one of these, so `https://host/notes/…`, `?next=/notes/…` and `a=/notes/…` stay text.
const BARE_PREV_CHARS = new Set(["(", "[", "{", "<", '"', "'", "*", "【", "（", "〔", "「", "『", "《", "〈", "，", "、", "：", "；"]);
const ANCHOR_CHAR_RE = /[A-Za-z0-9_-]/;
// U+2010–2012 and U+2212 are a model's `-`: after an id they mean the id goes on, so linking the part before would point
// elsewhere. En and em dashes are left out: prose such as `/notes/<uuid>— next` uses them after a complete path.
const BLOCKED_NEXT_RE = /[A-Za-z0-9_\-/?#\u2010-\u2012\u2212]/;
const WHITESPACE_RE = /\s/;

function bareStartAllowed(text: string, i: number, before: string | undefined): boolean {
  const prev = i === 0 ? before : text[i - 1];
  if (prev === undefined) return true;
  return WHITESPACE_RE.test(prev) || BARE_PREV_CHARS.has(prev);
}

/** The anchor is the only place where a model's U+2011 stands for `-`; one anywhere else keeps the link from matching. */
function normalizeAnchorHyphen(url: string): string {
  const hash = url.indexOf("#");
  return hash !== -1 && url.startsWith(`#b${NB_HYPHEN}`, hash) ? `${url.slice(0, hash + 2)}-${url.slice(hash + 3)}` : url;
}

/** The link is rebuilt from the parsed id, so no query, other origin or the model's own spelling reaches `href`. */
function siteNoteHref(url: string, siteOrigin: string): string | null {
  const parsed = parseSiteNoteHref(normalizeAnchorHyphen(url), siteOrigin);
  if (parsed === null || parsed.path.kind !== "ref" || !UUID_RE.test(parsed.path.ref)) return null;
  return wikilinkHref(parsed.path.ref.toLowerCase(), parsed.anchorBlockId);
}

function bareLinkAt(text: string, i: number, siteOrigin: string, before: string | undefined): { end: number; href: string } | null {
  if (!text.startsWith(NOTES_PREFIX, i) || !bareStartAllowed(text, i, before)) return null;
  const uuidEnd = i + NOTES_PREFIX.length + UUID_LENGTH;
  const uuid = text.slice(i + NOTES_PREFIX.length, uuidEnd);
  if (!UUID_RE.test(uuid)) return null;
  let end = uuidEnd;
  let anchor = "";
  if (text.startsWith("#b", end) && (text[end + 2] === "-" || text[end + 2] === NB_HYPHEN)) {
    let k = end + 3;
    while (k < text.length && ANCHOR_CHAR_RE.test(text[k]!)) k++;
    anchor = text.slice(end + 3, k);
    if (anchor === "") {
      // A source cut off right after `#b-` still names its note; anything else after the dash is not a path.
      if (k < text.length && !WHITESPACE_RE.test(text[k]!)) return null;
      const href = siteNoteHref(`${NOTES_PREFIX}${uuid}`, siteOrigin);
      return href === null ? null : { end: k, href };
    }
    if (anchor.length > ANCHOR_MAX) return null;
    end = k;
  }
  if (end < text.length && BLOCKED_NEXT_RE.test(text[end]!)) return null;
  const href = siteNoteHref(`${NOTES_PREFIX}${uuid}${anchor ? `#b-${anchor}` : ""}`, siteOrigin);
  return href === null ? null : { end, href };
}

function pushText(out: SourcedSegment[], text: string): void {
  if (text === "") return;
  const last = out[out.length - 1];
  if (last?.segment.kind === "text") {
    last.segment.text += text;
    last.source += text;
  } else {
    out.push({ segment: { kind: "text", text }, source: text });
  }
}

function segmentBare(text: string, from: number, to: number, siteOrigin: string, before: string | undefined, out: SourcedSegment[]): void {
  let textStart = from;
  let i = text.indexOf(NOTES_PREFIX, from);
  while (i !== -1 && i < to) {
    const hit = bareLinkAt(text, i, siteOrigin, before);
    if (hit === null) {
      i = text.indexOf(NOTES_PREFIX, i + 1);
      continue;
    }
    pushText(out, text.slice(textStart, i));
    const path = text.slice(i, hit.end);
    out.push({ segment: { kind: "link", text: path, href: hit.href, bare: true }, source: path });
    textStart = hit.end;
    i = text.indexOf(NOTES_PREFIX, hit.end);
  }
  pushText(out, text.slice(textStart, to));
}

function segmentWithSource(text: string, siteOrigin: string, before?: string): SourcedSegment[] {
  const out: SourcedSegment[] = [];
  let from = 0;
  for (const m of text.matchAll(MARKDOWN_LINK_RE)) {
    const label = m[1] ?? m[3] ?? "";
    const href = siteNoteHref(m[2] ?? m[4] ?? "", siteOrigin);
    // A label with no visible character would be a link with nothing to click; the bare-path rule then shows the path instead.
    if (href === null || label.replace(/[\s\p{Cf}]/gu, "") === "") continue;
    segmentBare(text, from, m.index, siteOrigin, before, out);
    out.push({ segment: { kind: "link", text: label, href, bare: false }, source: m[0] });
    from = m.index + m[0].length;
  }
  segmentBare(text, from, text.length, siteOrigin, before, out);
  return out;
}

/** For an `href` from `segmentChatText`, which is always rebuilt from a lower-case id. */
export function linkNoteId(href: string): string {
  return href.slice(NOTES_PREFIX.length, NOTES_PREFIX.length + UUID_LENGTH);
}

/**
 * Only `/notes/<uuid>` and `/notes/<uuid>#b-<id>` become links; everything else, images and HTML included, stays text.
 * `before` is the character just before `text` in the whole answer, for the bare-path rule at its start; `undefined`
 * counts as the start of a line.
 */
export function segmentChatText(text: string, siteOrigin: string, before?: string): ChatTextSegment[] {
  return segmentWithSource(text, siteOrigin, before).map((s) => s.segment);
}

/** The text as the model wrote it, except that a bare path shown as a link becomes a Markdown link, so it is still one after pasting. */
export function copyChatText(text: string, siteOrigin: string): string {
  return segmentWithSource(text, siteOrigin)
    .map(({ segment, source }) => (segment.kind === "link" && segment.bare ? `[${segment.text}](${segment.href})` : source))
    .join("");
}
