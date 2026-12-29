import { randomBytes } from "node:crypto";
import * as Y from "yjs";
import {
  KNOWLEDGE_PENDING_ID_PREFIX,
  MAX_HTML_DEPTH,
  YDOC_FRAGMENT,
  codeForLoadingDiagrams,
  diagramSources,
  dropOutsideMedia,
  extractLinkTargets,
  frameSources,
  framesToCode,
  knowledgeMemberIdsIn,
  onlyEmptyParagraphs,
  outsideMediaUrls,
  type KnowledgeFieldView,
  type KnowledgeProblem,
} from "@knotebook/shared";
import { existingNoteLinks, mayLinkNotes, withCheckedNewNoteLinks, type ExistingNoteLinks } from "../../ai/chat/notes/links.js";
import type { AnyPartialBlock, EditTarget, PlannedEdit } from "../../ai/edits/types.js";
import type { TransferSegment } from "../../db/schema.js";
import { listFamily } from "../../transfer/align.js";
import { baseHashes, newSalt } from "../../transfer/base-hash.js";
import { isLoneEmptyParagraph } from "../../transfer/decide.js";
import { exportNoteForTransfer } from "../../transfer/export-note.js";
import { diffLines, hashAgentLines, type LineDiff } from "../../transfer/line-diff.js";
import { indexTopLevel, sameCanonicalSeqIn } from "../../transfer/same-canonical.js";
import { planSync, type PlanSyncError, type SyncPlan } from "../../transfer/sync-plan.js";
import type { VisibleNoteTarget } from "./candidates.js";
import { decodeState, membersFor, storedMemberHandles, titlesFor, type AskFn } from "./doc-jobs.js";
import { outlineOf, topLevelSnapshot } from "./fingerprint.js";
import { knowledgeInfoById } from "./knowledge-write.js";
import { lostParagraphs } from "./lost-paragraphs.js";
import { siteOriginOf, type ParseDetail } from "./markdown.js";
import { toNoteMarkdown } from "./read.js";
import type { EditingRuntime } from "./runtime.js";
import { EditorSession, pickBlocks, topLevelBlocksById } from "./session.js";

export interface NoteEditRequest {
  sectionId: string;
  action: "replace_text" | "replace_section" | "add";
  /** `replace_text` only. */
  find?: string;
  markdown: string;
  /** The section as it was read in full. `replace_section` without it, or with another one, is `changed`. */
  fingerprint?: string;
}

export interface NoteEditProblem {
  /** Null: found when parsing the whole note, so it can't be told which edit caused it. */
  index: number | null;
  code: "section_not_found" | "not_found" | "ambiguous" | "changed" | "overlap" | "table_rows_only" | PlanSyncError;
  /** The section's text now, not shortened. */
  current?: string;
  fingerprint?: string;
  detail?: ParseDetail;
  fence?: string;
  knowledge?: KnowledgeProblem;
}

/** What a `replace_section` with text would take out of its section without a trace; `index` as in NoteEditProblem. */
export interface LostParagraphs { index: number; paragraphs: string[] }

/**
 * `unsplit`: the same changes with neighbouring blocks in one place. `leftOut` also counts what was removed from places that are not in
 * `edits` because nothing else was left of them.
 */
export type EditPlanResult =
  | { ok: true; edits: PlannedEdit[]; unsplit: PlannedEdit[]; leftOut: number; lost?: LostParagraphs[] }
  | { ok: false; code: "not_editable" | "too_complex" }
  | { ok: false; code: "refused"; problems: NoteEditProblem[] };

export type EditPlanDocOp = {
  kind: "editPlan";
  state: Uint8Array;
  owner: string;
  edits: NoteEditRequest[];
  /** The note's own group. A bare address in new text gets no title when its note is outside it. */
  groupId: string | null;
  /** All notes `owner` can read now: new links to any other note are taken out. */
  candidates: readonly VisibleNoteTarget[];
  siteOrigin: string;
  budgetMs: number;
  fields: KnowledgeFieldView;
};
/** `previous`: blocks to show as Markdown, which the note need not hold. */
export type EditTargetDocOp = { kind: "editTarget"; state: Uint8Array; target: EditTarget; previous?: AnyPartialBlock[]; fields: KnowledgeFieldView };

/** What the note already loads from outside, which new content may keep. */
export interface OutsideKeep {
  media: Set<string>;
  diagrams: Set<string>;
  frames: Set<string>;
}

/**
 * `target`: where the change goes now; `markdown`: its text now, "" for an insert. `gone`: none of its blocks is left.
 * `existing`: the notes the whole note links to. `prevType`: the type of the block right above the place. `start`: the number the
 * list item the target begins with is set to start at.
 */
export type EditTargetResult =
  | { ok: true; changed: boolean; target: EditTarget; markdown: string; previousMarkdown: string; keep: OutsideKeep; existing: ExistingNoteLinks; prevType: string | null; start?: number }
  | { ok: false; code: "gone" };

function outsideKeepOf(blocks: readonly unknown[], base: string): OutsideKeep {
  return { media: outsideMediaUrls(blocks, base), diagrams: diagramSources(blocks), frames: frameSources(blocks) };
}

/** Returns the same array when there is nothing to change. */
export function withoutOutside(blocks: AnyPartialBlock[], keep: OutsideKeep, base: string): { blocks: AnyPartialBlock[]; leftOut: number } {
  const { blocks: left, dropped } = dropOutsideMedia(blocks, base, keep.media);
  return { blocks: codeForLoadingDiagrams(framesToCode(left, keep.frames), keep.diagrams), leftOut: dropped };
}

const isBlank = (line: string): boolean => line.trim() === "";

function withoutBlankEdges(lines: readonly string[]): string[] {
  let a = 0;
  let b = lines.length;
  while (a < b && isBlank(lines[a]!)) a++;
  while (b > a && isBlank(lines[b - 1]!)) b--;
  return lines.slice(a, b);
}
const contentLines = (markdown: string): string[] => withoutBlankEdges(markdown.replace(/\r\n?/g, "\n").split("\n"));

/** Lines `[start, end)` of the whole export. */
interface LineRange {
  start: number;
  end: number;
}

/** Null when the section's blocks and the segments don't begin and end together. */
function sectionRange(segments: readonly TransferSegment[], segmentOf: ReadonlyMap<string, number>, blockIds: readonly string[]): LineRange | null {
  // Only the part before the first heading can be without blocks.
  if (blockIds.length === 0) return { start: 0, end: 0 };
  const first = segments[segmentOf.get(blockIds[0]!) ?? -1];
  const last = segments[segmentOf.get(blockIds[blockIds.length - 1]!) ?? -1];
  if (first === undefined || last === undefined || first.ids[0] !== blockIds[0] || last.ids[last.ids.length - 1] !== blockIds[blockIds.length - 1]) return null;
  return { start: first.start, end: last.start + last.count };
}

/** Offsets into the whole export joined with line breaks. */
interface Cut {
  index: number;
  from: number;
  to: number;
  text: string;
}

/** Stands for a line to take out; no text has a line of only this. */
const NO_LINE = "\u0000";
/** An odd number of backslashes: `\\` is an escaped one. */
const LINE_BREAK = /(?<!\\)(?:\\\\)*\\$/;

// Backticks after the opening ones make it inline code.
const FENCE = /^\s*(`{3,}(?!.*`)|~{3,})(.*)$/;
const HTML_OPEN = /^\s*<(blockquote|details|div|ol|ul)\b/i;
const BLOCK_TAG = "(?:address|article|aside|blockquote|center|dd|details|div|dl|dt|figcaption|figure|footer|form|h[1-6]|header|hr|li|main|nav|ol|p|section|summary|table|tbody|td|tfoot|th|thead|tr|ul)";
const HTML_CLOSE = new RegExp(`(?<!\\\\)</${BLOCK_TAG}>\\s*$`, "i");

// What ends a paragraph is what the note parser does, which is not CommonMark: `2. b`, a lone table row and any indentation do too.
const LIST_ITEM = /^\s*(?:[-*+]|\d+[.)])\s/;
const HEADING = /^\s*#{1,6}\s/;
const DIVIDER = /^\s*([-*_])(?:\s*\1){2,}\s*$/;
const TABLE_ROW = /^\s*\|.*\|\s*$/;
const TABLE_SEPARATOR = /^\s*\|(?:\s*:?-+:?\s*\|)+\s*$/;
const HTML_BLOCK = new RegExp(`^\\s*<(?:!--|/?${BLOCK_TAG}\\b)`, "i");
const BLOCK_STARTS = [HEADING, DIVIDER, TABLE_ROW, HTML_BLOCK, /^\s*(?:`{3}|~{3})/];
/** Makes the paragraph line above it a heading. */
const UNDERLINE = /^\s*(?:-{3,}|=+)\s*$/;

/** Whether `line` ends the code block that `mark` opened. */
function closesFence(line: string, mark: string): boolean {
  const m = FENCE.exec(line);
  return m !== null && m[1]![0] === mark[0] && m[1]!.length >= mark.length && isBlank(m[2]!);
}

/** The line that ends the code block or HTML element `lines[start]` opens; -1 when it opens neither, or one that never ends. */
function containerEnd(lines: readonly string[], start: number): number {
  const fence = FENCE.exec(lines[start]!);
  if (fence !== null) {
    const mark = fence[1]!;
    return lines.findIndex((l, i) => i > start && closesFence(l, mark));
  }
  const tag = HTML_OPEN.exec(lines[start]!)?.[1];
  if (tag === undefined) return -1;
  const tags = new RegExp(`<(/?)${tag}\\b`, "gi");
  let depth = 0;
  for (let i = start; i < lines.length; i++) {
    for (const m of lines[i]!.matchAll(tags)) depth += m[1] === "" ? 1 : -1;
    if (depth <= 0) return i;
    // Nested deeper than a note can hold, so the text is refused anyway; going on would cost the square of its length.
    if (depth > MAX_HTML_DEPTH) return -1;
  }
  return -1;
}

function inFence(lines: readonly string[], line: number): boolean {
  for (let i = 0; i <= line; i++) {
    if (!FENCE.test(lines[i]!)) continue;
    const end = containerEnd(lines, i);
    if (end === -1 || end >= line) return true;
    i = end;
  }
  return false;
}

class NoteText {
  readonly text: string;
  private readonly starts: number[] = [];
  constructor(readonly lines: readonly string[]) {
    let at = 0;
    for (const l of lines) {
      this.starts.push(at);
      at += l.length + 1;
    }
    this.text = lines.join("\n");
  }
  startOf(line: number): number {
    return this.starts[line]!;
  }
  endOf(line: number): number {
    return this.starts[line]! + this.lines[line]!.length;
  }
  lineAt(offset: number): number {
    let lo = 0;
    let hi = this.starts.length - 1;
    while (lo < hi) {
      const mid = (lo + hi + 1) >> 1;
      if (this.starts[mid]! <= offset) lo = mid;
      else hi = mid - 1;
    }
    return lo;
  }
}

/** Start of the only match, `ambiguous` for more than one (overlapping ones count). */
function onlyMatch(text: string, find: string, accept: (at: number) => boolean): number | "not_found" | "ambiguous" {
  let found = -1;
  for (let at = text.indexOf(find); at !== -1; at = text.indexOf(find, at + 1)) {
    if (!accept(at)) continue;
    if (found !== -1) return "ambiguous";
    found = at;
  }
  return found === -1 ? "not_found" : found;
}

function locateText(note: NoteText, range: LineRange, find: string): { from: number; to: number } | "not_found" | "ambiguous" {
  const wanted = contentLines(find);
  if (wanted.length === 0 || range.start === range.end) return "not_found";
  const base = note.startOf(range.start);
  const needle = wanted.join("\n");
  // "cat\n" must not match the start of "category", nor "\ncat" the end of "bobcat".
  const fromLineStart = /^\s*\n/.test(find);
  const toLineEnd = /\n\s*$/.test(find);
  const accepts = (text: string, length: number, lineEnd: boolean) => (at: number) =>
    (!fromLineStart || isBlank(text.slice(text.lastIndexOf("\n", at - 1) + 1, at))) && (!lineEnd || at + length === text.length || text[at + length] === "\n");
  const section = note.text.slice(base, note.endOf(range.end - 1));
  const exact = onlyMatch(section, needle, accepts(section, needle.length, toLineEnd));
  if (exact === "ambiguous") return exact;
  if (exact !== "not_found") return { from: base + exact, to: base + exact + needle.length };

  const trimmed = new NoteText(note.lines.slice(range.start, range.end).map(l => l.trimEnd()));
  const loose = wanted.map(l => l.trimEnd()).join("\n");
  // The same for "cat ", whose space was taken off.
  const at = onlyMatch(trimmed.text, loose, accepts(trimmed.text, loose.length, toLineEnd || wanted.at(-1) !== wanted.at(-1)!.trimEnd()));
  if (typeof at === "string") return at;
  const back = (offset: number): number => {
    const line = trimmed.lineAt(offset);
    return note.startOf(range.start + line) + offset - trimmed.startOf(line);
  };
  return { from: back(at), to: back(at + loose.length) };
}

/** Whether a line like a table row has two cells and spaces inside its outer bars, as rows are usually written; `|x| + |y|` is text. */
function spacedRow(line: string): boolean {
  const inside = line.trim().slice(1, -1);
  return /^\s/.test(inside) && isBlank(inside.at(-1)!) && inside.includes("|");
}

/** Rows without the line that makes a table of them. Beside a table, any row is meant for it. */
function onlyTableRows(note: NoteText, range: LineRange, markdown: readonly string[]): boolean {
  const added = markdown.filter(l => !isBlank(l));
  if (added.length === 0 || !added.every(l => TABLE_ROW.test(l)) || added.some(l => TABLE_SEPARATOR.test(l))) return false;
  return added.every(spacedRow) || note.lines.slice(range.start, range.end).some(l => TABLE_SEPARATOR.test(l));
}

function addAfter(note: NoteText, index: number, line: number, markdown: readonly string[]): Cut {
  const text = markdown.join("\n");
  if (line === 0) return { index, from: 0, to: 0, text: `${text}\n\n` };
  const at = note.endOf(line - 1);
  const joinsNext = line < note.lines.length && !isBlank(note.lines[line]!);
  return { index, from: at, to: at, text: `\n\n${text}${joinsNext ? "\n" : ""}` };
}

/** What whitespace put inside a line stands for: a new paragraph, a line break or neither. */
function lineBreaks(space: string): "\n\n" | "\n" | "" {
  const count = space.split("\n").length - 1;
  return count > 1 ? "\n\n" : count === 1 ? "\n" : "";
}

function cutFor(note: NoteText, range: LineRange, index: number, edit: NoteEditRequest): Cut | null | "not_found" | "ambiguous" | "table_rows_only" {
  const markdown = contentLines(edit.markdown);
  if (edit.action === "add" && onlyTableRows(note, range, markdown)) return "table_rows_only";
  if (edit.action === "add") return markdown.length === 0 ? null : addAfter(note, index, range.end, markdown);
  if (edit.action === "replace_section") {
    if (markdown.length === 0) return range.start === range.end ? null : { index, from: note.startOf(range.start), to: note.endOf(range.end - 1), text: NO_LINE };
    // Blank lines at the edges are empty paragraphs, which the text read from the section doesn't show.
    let { start, end } = range;
    while (start < end && isBlank(note.lines[start]!)) start++;
    while (end > start && isBlank(note.lines[end - 1]!)) end--;
    if (start === end) return addAfter(note, index, range.end, markdown);
    return { index, from: note.startOf(start), to: note.endOf(end - 1), text: markdown.join("\n") };
  }
  const found = locateText(note, range, edit.find ?? "");
  if (typeof found === "string") return found;
  const last = note.lineAt(found.to);
  const from = note.startOf(note.lineAt(found.from));
  const to = note.endOf(last);
  const textBefore = !isBlank(note.text.slice(from, found.from));
  const textAfter = !isBlank(note.text.slice(found.to, to));
  // Deleting whole lines leaves no blank line, which would split a table or a list.
  if (markdown.length === 0 && !textBefore && (!textAfter || note.text.slice(found.to, to) === "\\")) return { index, from, to, text: NO_LINE };
  const given = edit.markdown.replace(/\r\n?/g, "\n");
  if (markdown.length === 0) return { index, ...found, text: lineBreaks(given) || given };
  const above = lineBreaks(/^\s*/.exec(given)![0]);
  const lead = textBefore ? above : above === "\n\n" && !isBlank(note.lines[note.lineAt(found.from) - 1] ?? "") ? "\n" : "";
  // A single one at the end is more likely how the text was sent than a line break meant for the middle of a line.
  const tail = textAfter && lineBreaks(/\s*$/.exec(given)![0]) === "\n\n" ? "\n\n" : "";
  // An HTML block goes on to the next blank line, so it would take in the line below.
  const joinsNext = !textAfter && HTML_CLOSE.test(markdown.at(-1)!) && !isBlank(note.lines[last + 1] ?? "") && !inFence(note.lines, last);
  return { index, ...found, text: lead + markdown.join("\n") + (joinsNext ? "\n" : tail) };
}

/** Text put inside a new code block or HTML element keeps its lines but not its blocks, so those lines can't stand for the old blocks. */
function unpairWrapped(lines: readonly string[], pair: Int32Array): void {
  const from = new Int32Array(lines.length).fill(-1);
  pair.forEach((j, k) => {
    if (j !== -1) from[j] = k;
  });
  for (let i = 0; i < lines.length; i++) {
    const end = containerEnd(lines, i);
    if (end === -1) {
      // The text is refused for it; looking on from every later one would cost the square of its length.
      if (FENCE.test(lines[i]!)) return;
      continue;
    }
    let whole = from[i] !== -1;
    for (let j = i + 1; whole && j <= end; j++) whole = from[j] === from[i]! + j - i;
    if (!whole) {
      for (let j = i; j <= end; j++) if (from[j] !== -1) pair[from[j]!] = -1;
    }
    i = end;
  }
}

function quoted(line: string): { depth: number; text: string } {
  const marks = /^(?:\s{0,3}>)*/.exec(line)![0];
  return { depth: marks.split(">").length - 1, text: line.slice(marks.length) };
}

/** Whether the paragraph of `line` ends with it; `apart` when only a blank line keeps `next` out of its block. */
function endsAbove(line: string, next: string, added: boolean, nextAdded: boolean, inList: boolean): "no" | "yes" | "apart" {
  const here = quoted(line);
  const below = quoted(next);
  if (isBlank(below.text)) return "yes";
  // Without its own ">", new text still goes on in the quote; text that was outside it stays outside.
  if ((below.depth < here.depth && !nextAdded) || HTML_BLOCK.test(below.text) || HTML_BLOCK.test(here.text) || HTML_CLOSE.test(here.text) || UNDERLINE.test(below.text)) return "apart";
  if (LIST_ITEM.test(below.text) || below.depth > here.depth) return "yes";
  // Inside a quote the text of these would run on from the line above.
  if (BLOCK_STARTS.some(b => b.test(below.text))) return below.depth > 0 ? "apart" : "yes";
  if (inList && !/^\s/.test(below.text)) return "yes";
  if (here.depth > 0 && HEADING.test(here.text)) return "apart";
  // The export doesn't escape a paragraph line that looks like a table row.
  return [LIST_ITEM, HEADING, DIVIDER].some(b => b.test(here.text)) || (added && TABLE_ROW.test(here.text)) ? "yes" : "no";
}

/** The backslash of a line break shows as text once its paragraph ends with that line. Only looks at `touched` lines. */
function withoutLooseLineBreaks(lines: readonly string[], touched: Set<number>, pair: Int32Array): string[] {
  const kept = new Set(pair);
  const inList: boolean[] = [];
  const code: ("inside" | "end" | null)[] = [];
  let fence: string | null = null;
  lines.forEach((l, i) => {
    if (fence === null) {
      fence = FENCE.exec(l)?.[1] ?? null;
      code.push(fence === null ? null : "inside");
    } else {
      const ends = closesFence(touched.has(i) && LINE_BREAK.test(l) ? l.slice(0, -1) : l, fence);
      code.push(ends ? "end" : "inside");
      if (ends) fence = null;
    }
    inList.push(code[i] === null && (LIST_ITEM.test(l) || (inList[i - 1] === true && /^(?:\s|$)/.test(l))));
  });

  // From the end, because an empty line taken out leaves the line above it at the end of the paragraph.
  const movedTo = new Int32Array(lines.length).fill(-1);
  const out: string[] = [];
  for (let i = lines.length - 1; i >= 0; i--) {
    const l = lines[i]!;
    const line = l.slice(0, -1);
    let ends: "no" | "yes" | "apart" = "no";
    if (code[i] !== "inside" && touched.has(i) && LINE_BREAK.test(l)) {
      const empty = isBlank(quoted(line).text);
      // Left of a line whose text was replaced by a paragraph of its own.
      const left = empty && !kept.has(i) && isBlank(lines[i - 1] ?? "");
      ends = code[i] === "end" || left ? "yes" : endsAbove(line, out.at(-1) ?? "", !kept.has(i), !kept.has(i + 1), inList[i]!);
      if (empty && ends !== "no") {
        touched.add(i - 1);
        continue;
      }
    }
    if (ends === "apart") out.push("");
    if (ends === "no") movedTo[i] = out.length;
    out.push(ends === "no" ? l : line);
  }
  out.reverse();
  pair.forEach((j, k) => {
    if (j !== -1) pair[k] = movedTo[j] === -1 ? -1 : out.length - 1 - movedTo[j]!;
  });
  return out;
}

type CheckLinks = (before: readonly string[], text: string, added: ReadonlyArray<readonly [from: number, to: number]>) => string;

/** The lines at the end of `lines` that decide whether what follows is code. */
function openContext(lines: readonly string[]): string[] {
  for (let i = 0; i < lines.length; i++) {
    if (!FENCE.test(lines[i]!)) continue;
    const end = containerEnd(lines, i);
    if (end === -1) return [lines[i]!];
    i = end;
  }
  let from = lines.length;
  while (from > 0 && !isBlank(lines[from - 1]!)) from--;
  return lines.slice(from);
}

function linkChecker(op: EditPlanDocOp, note: NoteText, doc: Y.Doc): CheckLinks {
  let existing: ExistingNoteLinks | undefined;
  return (before, text, added) => {
    if (!mayLinkNotes(text)) return text;
    existing ??= existingNoteLinks(note.text, op.siteOrigin, extractLinkTargets(doc));
    const context = openContext(before).map(l => `${l}\n`).join("");
    const at = context.length;
    const isNew = (start: number, end: number) => start >= at && added.some(([from, to]) => start <= at + to && end >= at + from);
    return withCheckedNewNoteLinks(context + text, op.siteOrigin, { targets: op.candidates, groupId: op.groupId, existing, isNew }).slice(at);
  };
}

/** Diffs only the lines the cuts touch: over the whole note, a line outside them could be paired with an equal one elsewhere and count as changed. */
async function applyCuts(note: NoteText, lineKinds: readonly number[], cuts: readonly Cut[], checkLinks: CheckLinks): Promise<{ lines: string[]; diff: LineDiff }> {
  const key = randomBytes(32);
  const salt = newSalt();
  const out: string[] = [];
  const touched = new Set<number>();
  const pair = new Int32Array(note.lines.length).fill(-1);
  const diff: LineDiff = { pair, overflow: false, anchored: 0, degradedLines: 0, maxDepthSeen: 0, checkpoints: 0, work: 0 };
  if (note.lines.length === 0) {
    const text = cuts.map(c => c.text).join("");
    return { lines: checkLinks([], text, [[0, text.length]]).split("\n"), diff };
  }
  let line = 0;
  const copyUntil = (end: number) => {
    for (; line < end; line++) {
      pair[line] = out.length;
      out.push(note.lines[line]!);
    }
  };
  for (let i = 0; i < cuts.length; ) {
    const first = note.lineAt(cuts[i]!.from);
    let last = first;
    let at = note.startOf(first);
    let text = "";
    const added: Array<[number, number]> = [];
    for (; i < cuts.length && note.lineAt(cuts[i]!.from) <= last; i++) {
      const c = cuts[i]!;
      text += note.text.slice(at, c.from);
      added.push([text.length, text.length + c.text.length]);
      text += c.text;
      at = c.to;
      last = Math.max(last, note.lineAt(c.to));
    }
    copyUntil(first);
    const end = last + 1;
    text += note.text.slice(at, note.endOf(last));
    const checked = checkLinks(out, text, added);
    // Text that was only such links would otherwise delete what it was to replace.
    if (checked !== text && isBlank(checked)) {
      copyUntil(end);
      continue;
    }
    const changed = checked.split("\n").filter(l => l !== NO_LINE);
    const old = note.lines.slice(first, end);
    if (changed.length > 0) {
      const h = baseHashes(key, salt, { body: "", title: "", tags: [], lines: old, kinds: lineKinds.slice(first, end) });
      const d = await diffLines({ hashes: h.lineHashes, kinds: h.lineKinds }, await hashAgentLines(key, salt, changed));
      d.pair.forEach((j, k) => {
        if (j !== -1) pair[first + k] = out.length + j;
      });
      diff.overflow ||= d.overflow;
    }
    for (let l = out.length - 1; l <= out.length + changed.length; l++) touched.add(l);
    out.push(...changed);
    line = end;
  }
  copyUntil(note.lines.length);
  const lines = withoutLooseLineBreaks(out, touched, pair);
  unpairWrapped(lines, pair);
  return { lines, diff };
}

/** `planSync` refuses a note without content, but deleting the last of it is a valid change. */
function deletionsOf(segments: readonly TransferSegment[], pair: Int32Array): PlannedEdit[] {
  const edits: PlannedEdit[] = [];
  let ids: string[] = [];
  let fps: string[] = [];
  const flush = () => {
    if (ids.length > 0) edits.push({ target: { kind: "delete", ids, fps }, blocks: [], leftOut: 0 });
    ids = [];
    fps = [];
  };
  for (const s of segments) {
    if (pair.subarray(s.start, s.start + s.count).every(j => j !== -1)) flush();
    else {
      ids.push(...s.ids);
      fps.push(...s.fps);
    }
  }
  flush();
  return edits;
}

/** Offsets `[from, to)` into both the region's base blocks and its parsed blocks, one per place; null when the region stays whole. */
function splitRewrite(baseTypes: readonly string[], wholeSegments: boolean, parsed: readonly AnyPartialBlock[]): Array<[number, number]> | null {
  if (!wholeSegments || parsed.length !== baseTypes.length || parsed.some((b, i) => b.type !== baseTypes[i])) return null;
  const parts: Array<[number, number]> = [];
  for (let i = 0; i < baseTypes.length; i++) {
    const last = parts[parts.length - 1];
    // Items of one list belong together.
    if (last !== undefined && listFamily(baseTypes[i]!) !== null && listFamily(baseTypes[i - 1]!) !== null) last[1] = i + 1;
    else parts.push([i, i + 1]);
  }
  return parts;
}

interface Place {
  edit: PlannedEdit;
  region: number;
  from: number;
  to: number;
  /** Not known to differ from what is stored, since `planSync` compared something else. */
  recheck: boolean;
}

/** Which of the places would write what is already there. */
async function unchangedPlaces(runtime: EditingRuntime, current: Y.XmlFragment, places: readonly Place[]): Promise<Set<Place>> {
  const unchanged = new Set<Place>();
  if (places.length === 0) return unchanged;
  const scratch = new Y.Doc();
  const inserted: string[][] = [];
  const s = await EditorSession.open(runtime, scratch);
  try {
    let tail = s.editor.document[0]!.id;
    for (const p of places) {
      const ids = s.editor.insertBlocks(p.edit.blocks, tail, "after").map(b => b.id);
      inserted.push(ids);
      tail = ids[ids.length - 1]!;
    }
  } finally {
    s.close();
  }
  const written = indexTopLevel(scratch.getXmlFragment(YDOC_FRAGMENT));
  const stored = indexTopLevel(current);
  places.forEach((p, i) => {
    if (p.edit.target.kind === "insert") return;
    const a = sameCanonicalSeqIn(written, inserted[i]!);
    const b = sameCanonicalSeqIn(stored, p.edit.target.ids);
    if (a !== null && b !== null && a.length === b.length && a.every((x, k) => x === b[k])) unchanged.add(p);
  });
  return unchanged;
}

function joined(places: readonly Place[]): PlannedEdit[] {
  const out: PlannedEdit[] = [];
  let prev: Place | null = null;
  for (const p of places) {
    const last = out[out.length - 1];
    if (prev !== null && last !== undefined && prev.region === p.region && prev.to === p.from && last.target.kind === "rewrite" && p.edit.target.kind === "rewrite") {
      out[out.length - 1] = {
        target: { kind: "rewrite", ids: [...last.target.ids, ...p.edit.target.ids], fps: [...last.target.fps, ...p.edit.target.fps] },
        blocks: [...last.blocks, ...p.edit.blocks],
        leftOut: last.leftOut + p.edit.leftOut,
      };
    } else out.push(p.edit);
    prev = p;
  }
  return out;
}

async function placesOf(
  runtime: EditingRuntime,
  plan: SyncPlan,
  segments: readonly TransferSegment[],
  typeOf: ReadonlyMap<string, string>,
  current: Y.XmlFragment,
  keep: OutsideKeep,
): Promise<{ edits: PlannedEdit[]; unsplit: PlannedEdit[]; leftOut: number }> {
  let leftOut = 0;
  const places: Place[] = [];
  plan.regions.forEach((r, region) => {
    if (plan.decisions[region]!.mark === "same") return;
    if (r.kind === "delete") {
      places.push({ edit: { target: { kind: "delete", ids: r.baseIds, fps: r.baseFps }, blocks: [], leftOut: 0 }, region, from: 0, to: 0, recheck: false });
      return;
    }
    const parsed = plan.parsed[region]!;
    const split = r.kind === "rewrite" ? splitRewrite(r.baseIds.map(id => typeOf.get(id)!), r.segIdx.every(k => segments[k]!.ids.length === 1), parsed) : null;
    for (const [from, to] of split ?? [[0, parsed.length] as const]) {
      const asked = split === null ? parsed : parsed.slice(from, to);
      const { blocks, leftOut: dropped } = withoutOutside(asked, keep, runtime.baseUrl);
      leftOut += dropped;
      // Without this, a paragraph rewritten into an outside image would be deleted.
      if (blocks !== asked && onlyEmptyParagraphs(blocks)) continue;
      const target: EditTarget =
        r.kind === "insert"
          ? // The blocks right next to it, empty paragraphs included, so that the place can be checked by the two still being adjacent.
            { kind: "insert", prevId: segments[r.prevSeg]?.ids.at(-1) ?? null, nextId: segments[r.nextSeg]?.ids[0] ?? null }
          : { kind: "rewrite", ids: split === null ? r.baseIds : r.baseIds.slice(from, to), fps: split === null ? r.baseFps : r.baseFps.slice(from, to) };
      places.push({ edit: { target, blocks, leftOut: dropped }, region, from, to, recheck: r.kind === "rewrite" && (blocks !== asked || (split !== null && split.length > 1)) });
    }
  });
  const unchanged = await unchangedPlaces(runtime, current, places.filter(p => p.recheck));
  const left = places.filter(p => !unchanged.has(p));
  return { edits: left.map(p => p.edit), unsplit: joined(left), leftOut };
}

export async function editPlanOp(runtime: EditingRuntime, op: EditPlanDocOp, ask: AskFn): Promise<EditPlanResult> {
  const doc = decodeState(op.state);
  const current = doc.getXmlFragment(YDOC_FRAGMENT);
  const cur = topLevelSnapshot(current);
  const { outline } = outlineOf(current);
  const knowledge = knowledgeInfoById(current);
  // Mounting can change a document, so the export gets its own copy.
  const copy = decodeState(op.state);
  const titles = await titlesFor(copy, ask);
  const handleOf = await storedMemberHandles(ask, knowledge, op.fields);
  let keep = outsideKeepOf([], runtime.baseUrl);
  const ex = await exportNoteForTransfer(runtime, copy, titles, { fields: op.fields, handleOf, inspect: blocks => (keep = outsideKeepOf(blocks, runtime.baseUrl)) });
  if (ex.segments === null) return { ok: false, code: "not_editable" };

  const note = new NoteText(ex.lines);
  const segmentOf = new Map(ex.segments.flatMap((s, i) => s.ids.map(id => [id, i] as const)));
  const problems: NoteEditProblem[] = [];
  const cuts: Cut[] = [];
  const nowOf = new Map<string, { current: string; fingerprint: string }>();
  for (const [index, edit] of op.edits.entries()) {
    const section = outline.find(s => s.sectionId === edit.sectionId);
    if (section === undefined) {
      problems.push({ index, code: "section_not_found" });
      continue;
    }
    const range = sectionRange(ex.segments, segmentOf, section.blockIds);
    if (range === null) return { ok: false, code: "not_editable" };
    nowOf.set(edit.sectionId, { current: withoutBlankEdges(ex.lines.slice(range.start, range.end)).join("\n"), fingerprint: section.fingerprint });
    const cut = edit.action === "replace_section" && edit.fingerprint !== section.fingerprint ? "changed" : cutFor(note, range, index, edit);
    if (typeof cut === "string") problems.push({ index, code: cut, ...nowOf.get(edit.sectionId)! });
    else if (cut !== null) cuts.push(cut);
  }
  cuts.sort((a, b) => a.from - b.from || a.to - b.to || a.index - b.index);
  let end = 0;
  for (const c of cuts) {
    if (c.from < end) problems.push({ index: c.index, code: "overlap", ...nowOf.get(op.edits[c.index]!.sectionId)! });
    end = Math.max(end, c.to);
  }
  if (problems.length > 0) return { ok: false, code: "refused", problems: problems.sort((a, b) => a.index! - b.index!) };

  const lost = op.edits.flatMap((edit, index): LostParagraphs[] => {
    if (edit.action !== "replace_section" || isBlank(edit.markdown)) return [];
    // Text that another edit puts elsewhere in the note is moved, not lost.
    const paragraphs = lostParagraphs(nowOf.get(edit.sectionId)!.current, edit.markdown, op.edits.filter(e => e !== edit).map(e => e.markdown));
    return paragraphs.length > 0 ? [{ index, paragraphs }] : [];
  });

  const { lines, diff } = await applyCuts(note, ex.lineKinds, cuts, linkChecker(op, note, doc));
  if (lines.every(isBlank)) {
    const edits = deletionsOf(ex.segments, diff.pair);
    return { ok: true, edits, unsplit: edits, leftOut: 0 };
  }
  // A lone empty paragraph is replaced, not kept beside what is added.
  const segments = isLoneEmptyParagraph(current) ? [] : ex.segments;
  const storedIds = knowledgeMemberIdsIn(knowledge.values(), op.fields);
  const planned = await planSync(runtime, {
    writerId: op.owner,
    fileBudget: { remainingMs: op.budgetMs },
    segments,
    baseLineCount: ex.lines.length,
    agentLines: lines,
    diff,
    cur,
    curFragment: current,
    candidates: op.candidates,
    siteOrigin: op.siteOrigin,
    knowledge: { current: knowledge, fields: op.fields, members: tokens => membersFor(ask, tokens, storedIds) },
  });
  if (!planned.ok) {
    if (planned.detail === "too_complex") return { ok: false, code: "too_complex" };
    const { ok: _ok, ...problem } = planned;
    return { ok: false, code: "refused", problems: [{ index: null, ...problem }] };
  }
  const places = await placesOf(runtime, planned.plan, segments, new Map(ex.ids.map((id, i) => [id, ex.types[i]!])), current, keep);
  return { ok: true, ...places, ...(lost.length > 0 ? { lost } : {}) };
}

/** Where the target is now: itself when nothing changed, else from the first to the last of its blocks that are left. Null: none is. */
function targetNow(target: EditTarget, current: Y.XmlFragment): { changed: boolean; target: EditTarget } | null {
  const { ids, fps } = topLevelSnapshot(current);
  const at = new Map(ids.map((id, i) => [id, i]));
  if (target.kind === "insert") {
    const { prevId, nextId } = target;
    if (prevId === null && nextId === null) return ids.length === 0 || isLoneEmptyParagraph(current) ? { changed: false, target } : null;
    const prev = prevId === null ? undefined : at.get(prevId);
    const next = nextId === null ? undefined : at.get(nextId);
    const insertAt = prev !== undefined ? prev + 1 : next;
    if (insertAt === undefined) return null;
    const now: EditTarget = { kind: "insert", prevId: ids[insertAt - 1] ?? null, nextId: ids[insertAt] ?? null };
    return { changed: now.prevId !== prevId || now.nextId !== nextId, target: now };
  }
  const left = target.ids.flatMap(id => at.get(id) ?? []);
  if (left.length === 0) return null;
  const from = left.reduce((a, b) => Math.min(a, b));
  const to = left.reduce((a, b) => Math.max(a, b)) + 1;
  const now = { kind: target.kind, ids: ids.slice(from, to), fps: fps.slice(from, to) };
  const same = now.ids.length === target.ids.length && now.ids.every((id, i) => id === target.ids[i] && now.fps[i] === target.fps[i]);
  return { changed: !same, target: now };
}

/** The Markdown of a few blocks loses the spaces at its start; full-width ones there indent the paragraph. */
function withIndent(first: { type: string; content?: unknown } | undefined, markdown: string): string {
  const inline = first?.type === "paragraph" && Array.isArray(first.content) ? (first.content[0] as { type?: unknown; text?: unknown } | undefined) : undefined;
  const indent = inline?.type === "text" && typeof inline.text === "string" ? /^[\u3000\u00a0]*/.exec(inline.text)![0] : "";
  return markdown.startsWith(indent) ? markdown : indent + markdown;
}

export async function editTargetOp(runtime: EditingRuntime, op: EditTargetDocOp, ask: AskFn): Promise<EditTargetResult> {
  const doc = decodeState(op.state);
  const current = doc.getXmlFragment(YDOC_FRAGMENT);
  const now = targetNow(op.target, current);
  if (now === null) return { ok: false, code: "gone" };
  // Read before the mount, which can change the document.
  const above = now.target.kind === "insert" ? now.target.prevId : null;
  const { ids, types } = topLevelSnapshot(current);
  const prevType = now.target.kind === "insert" ? (above === null ? null : (types[ids.indexOf(above)] ?? null)) : (types[ids.indexOf(now.target.ids[0]!) - 1] ?? null);
  const linked = extractLinkTargets(doc);
  const titles = await titlesFor(doc, ask);
  const handleOf = await storedMemberHandles(ask, knowledgeInfoById(current), op.fields);
  let found: Omit<Extract<EditTargetResult, { ok: true }>, "previousMarkdown">;
  const s = await EditorSession.open(runtime, doc);
  try {
    const keep = outsideKeepOf(s.editor.document, runtime.baseUrl);
    const blocks = now.target.kind === "insert" ? [] : pickBlocks(topLevelBlocksById(s.editor), now.target.ids);
    const markdown = now.target.kind === "insert" ? "" : withIndent(blocks[0], toNoteMarkdown(s.editor, blocks, titles, op.fields, handleOf));
    const whole = toNoteMarkdown(s.editor, s.editor.document, titles, op.fields, handleOf);
    const first = blocks[0];
    const start = first?.type === "numberedListItem" ? first.props.start : undefined;
    found = { ok: true, ...now, markdown, keep, existing: existingNoteLinks(whole, siteOriginOf(runtime.baseUrl), linked), prevType, ...(start === undefined ? {} : { start }) };
  } finally {
    s.close();
  }
  return { ...found, previousMarkdown: await markdownOf(runtime, op.previous ?? [], op.fields, ask) };
}

/** Blocks that aren't in a document, as the Markdown a note holding them would read as. */
async function markdownOf(runtime: EditingRuntime, blocks: AnyPartialBlock[], fields: KnowledgeFieldView, ask: AskFn): Promise<string> {
  if (blocks.length === 0) return "";
  const scratch = new Y.Doc();
  const s = await EditorSession.open(runtime, scratch);
  try {
    s.editor.insertBlocks(blocks, s.editor.document[0]!.id, "after");
    const titles = await titlesFor(scratch, ask);
    const handleOf = await storedMemberHandles(ask, knowledgeInfoById(scratch.getXmlFragment(YDOC_FRAGMENT)), fields);
    // The first is the empty paragraph the mount put in.
    const written = s.editor.document.slice(1);
    const markdown = withIndent(written[0], toNoteMarkdown(s.editor, written, titles, fields, handleOf));
    // Text with a pending id is refused when it is read back; without an id the knowledge gets a new one.
    return markdown.replace(new RegExp(`^id: ${KNOWLEDGE_PENDING_ID_PREFIX}\\d+\\n`, "gm"), "");
  } finally {
    s.close();
  }
}
