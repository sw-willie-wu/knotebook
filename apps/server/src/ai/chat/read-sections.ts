import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ChatFailedReason, ChatReadCut } from "@knotebook/shared";
import { truncateText } from "../../mcp/limits.js";
import { parseIdRange } from "./file-reads.js";
import type { ChatToolBudget } from "./loop.js";
import { refusalContent } from "./strings.js";
import { filePartsResult, NOT_SENT_BUDGET, NOT_SENT_FILE_PARTS, NOT_SENT_SPLIT, PART_IDS_MAX, READ_PARTS_MAX, READ_PARTS_ROOMY, sectionsResult, toSectionEntry, TRUNCATED_BUDGET, type AttachmentStructured, type FilePartEntry, type SectionEntry } from "./tools.js";

export const OFFSET_NEEDS_ONE_ID_MESSAGE = "`offset` can only be given with exactly one id in `section_ids`.";
export const BOTH_SECTION_FORMS_MESSAGE = "Give `section_ids` or `section_id`, not both.";
export interface ReadSectionsArgs { note_id: string; section_ids: string[]; offset?: number }
export type SectionReader = (args: { note_id: string; section_id: string; offset?: number }) => Promise<CallToolResult>;
/** One page as MCP `read_note_section` gives it. */
export type SectionStructured = { section: { id: string; level: number; chars: number; markdown: string; fingerprint?: string }; truncated: boolean; nextOffset: number | null; lastEdited: unknown };
/** `error`: the first read's own, when nothing was read because of it. */
type PartsRefused = { kind: "refused"; content: string; reason: ChatFailedReason; calls: number; error?: CallToolResult };
/** `held_back`: it didn't fit what this step may still bring back; otherwise what is left of the question. */
type NothingFits = { kind: "budget_exhausted" } | { kind: "held_back" };
/** `read`: the pages whose text was sent, in order. `notSent`: the ids asked for that were held back. */
export type ReadSectionsOutcome = { kind: "ok"; content: string; count: number; read: SectionStructured[]; notSent: string[]; calls: number; cut?: ChatReadCut } | PartsRefused | NothingFits;
/** `read`: the results whose text was sent, in order. `notSent`: as for sections. */
export type ReadFilePartsOutcome = { kind: "ok"; content: string; read: AttachmentStructured[]; notSent: string[]; calls: number; cut?: ChatReadCut } | PartsRefused | NothingFits;

/** The loop waits for a running tool after a stop rather than ending first, so every read checks; a query already running isn't interrupted. */
export function throwIfStopped(signal: AbortSignal): void {
  signal.throwIfAborted();
}

/** `section_id` is still taken from models that learnt the one-section form; it isn't offered in the schema. */
export function normalizeSectionArgs(args: unknown): { args: unknown } | { message: string } {
  if (args === null || typeof args !== "object" || Array.isArray(args) || !("section_id" in args)) return { args };
  if ("section_ids" in args) return { message: BOTH_SECTION_FORMS_MESSAGE };
  const { section_id: id, ...rest } = args as Record<string, unknown>;
  if (typeof id !== "string") return { args };
  return { args: { ...rest, section_ids: [id] } };
}

export const BOTH_PART_FORMS_MESSAGE = "Give `section_id` or `section_ids`, not both.";

export const RANGE_INVALID_MESSAGE = "A range in `section_ids` goes from a lower to a higher part of the same kind, such as `p11-20`.";
export const TOO_MANY_PARTS_MESSAGE = `\`section_ids\` can name at most ${PART_IDS_MAX} parts in one call. Ask for fewer, and for the rest in your next call.`;

function expandPartIds(given: readonly string[]): { ids: string[] } | { message: string } {
  const ids = new Set<string>();
  for (const id of given) {
    const r = parseIdRange(id);
    if (r === null || r.to < r.from) return { message: RANGE_INVALID_MESSAGE };
    for (let n = r.from; n <= r.to; n++) {
      ids.add(`${r.prefix}${n}`);
      // Not after the range: one can name a million parts.
      if (ids.size > PART_IDS_MAX) return { message: TOO_MANY_PARTS_MESSAGE };
    }
  }
  return { ids: [...ids] };
}

/** A file's arguments with one part named by `section_id`, or two or more by `partIds`. */
export function normalizePartArgs(args: Record<string, unknown>): { args: Record<string, unknown>; partIds?: string[] } | { message: string } {
  const { section_ids: given, ...rest } = args;
  if (given === undefined) return { args };
  if (rest.section_id !== undefined) return { message: BOTH_PART_FORMS_MESSAGE };
  const expanded = expandPartIds(given as string[]);
  if ("message" in expanded) return expanded;
  const partIds = expanded.ids;
  if (partIds.length === 1) return { args: { ...rest, section_id: partIds[0] } };
  return rest.offset === undefined ? { args: rest, partIds } : { message: OFFSET_NEEDS_ONE_ID_MESSAGE };
}

export interface ToolErrorFields { code: string; message: string }

export function failedReasonFor(code: string): ChatFailedReason {
  if (code === "not_found" || code === "too_many_requests" || code === "section_not_found") return code;
  return code === "invalid_body" ? "invalid_arguments" : "internal";
}

// The longest message of a tool chat runs has about 250 characters, and its end says what to do next.
const TOOL_ERROR_CHARS = 400;

export function toolErrorContent(e: ToolErrorFields): string {
  return refusalContent(e.code, truncateText(e.message, TOOL_ERROR_CHARS).text);
}

// The longest `more` and stop code are measured in, so whichever one the result ends up with stays within the size it was checked against.
const cutTexts = (cut: ChatReadCut): string => [NOT_SENT_BUDGET[cut], TRUNCATED_BUDGET[cut]].join(" ");
const MORE_RESERVE = (["room", "calls", "time"] as const).map(cutTexts).reduce((a, b) => (b.length > a.length ? b : a));
const CODE_RESERVE = "too_many_requests";

type NotFoundPart = { id: string; code: "section_not_found" };

/** `build` gets the results whose text is in `parts`, so it can take what stands once per call from them. */
interface PartsCall<S, P> {
  ids: readonly string[];
  read(id: string): Promise<CallToolResult>;
  toPart(s: S): P;
  /** Not read in this call whatever room is left; they end `notSent`. */
  later?: readonly string[];
  /** Past the first `from` ids, reading goes on only while the result stays within `chars` and `allowed` says so. */
  beyond?: { from: number; chars: number; allowed(): boolean };
  /** Known from what was read not to exist, so it isn't looked up. */
  isMissing?(id: string, last: S): boolean;
  build(o: { parts: readonly (P | NotFoundPart)[]; read: readonly S[]; notSent?: readonly string[]; more?: string; code?: string }): string;
  splitMessage: string;
}

export async function runReadSections(
  args: ReadSectionsArgs,
  read: SectionReader,
  budget: ChatToolBudget,
  listChars: number,
  ignored: readonly string[],
  signal: AbortSignal,
): Promise<ReadSectionsOutcome> {
  const ids = [...new Set(args.section_ids)];
  if (args.offset !== undefined && ids.length !== 1) return offsetRefused();
  const out = await runReadParts<SectionStructured, SectionEntry>(
    {
      ids,
      read: id => read({ note_id: args.note_id, section_id: id, ...(args.offset !== undefined ? { offset: args.offset } : {}) }),
      toPart: toSectionEntry,
      build: ({ parts, read: sent, ...rest }) => sectionsResult({ noteId: args.note_id, sections: parts, ...rest, lastEdited: sent[0]?.lastEdited, ignored }),
      splitMessage: NOT_SENT_SPLIT,
    },
    budget,
    listChars,
    signal,
  );
  if (out.kind === "budget_exhausted" || out.kind === "held_back") return out;
  return out.kind === "ok"
    ? { kind: "ok", content: out.content, count: out.read.length, read: out.read, notSent: out.notSent, calls: out.calls, ...(out.cut === undefined ? {} : { cut: out.cut }) }
    : { kind: "refused", content: out.content, reason: out.reason, calls: out.calls };
}

const offsetRefused = (): PartsRefused => ({ kind: "refused", content: refusalContent("invalid_arguments", OFFSET_NEEDS_ONE_ID_MESSAGE), reason: "invalid_arguments", calls: 0 });

/**
 * Two or more parts of one file; a single one keeps the one-part result. Like that one, only what is left of the question bounds the first READ_PARTS_MAX,
 * not the size of a list. When reads aren't counted there can be more, up to half of what is left: the other half is for later reads and the answer.
 * `mayGoOn`: whether the person's reads allow more than those first ones.
 */
export async function runReadFileParts(
  ids: readonly string[],
  read: (id: string) => Promise<CallToolResult>,
  budget: ChatToolBudget,
  ignored: readonly string[],
  signal: AbortSignal,
  mayGoOn: () => boolean = () => true,
): Promise<ReadFilePartsOutcome> {
  const most = budget.calls === Infinity ? READ_PARTS_ROOMY : READ_PARTS_MAX;
  return runReadParts<AttachmentStructured, FilePartEntry>(
    {
      ids: ids.slice(0, most),
      later: ids.slice(most),
      beyond: { from: READ_PARTS_MAX, chars: Math.floor(budget.chars / 2), allowed: mayGoOn },
      isMissing: (id, last) => last.nextSectionId === null && Number(/\d+$/.exec(id)![0]) > last.part.number,
      read,
      toPart: s => ({ ...s.part, truncated: s.truncated, nextOffset: s.nextOffset }),
      build: ({ read: sent, ...rest }) => filePartsResult({ ...rest, last: sent.at(-1), ignored }),
      splitMessage: NOT_SENT_FILE_PARTS,
    },
    budget,
    budget.chars,
    signal,
  );
}

async function runReadParts<S, P extends { truncated: boolean }>(
  { ids, later = [], beyond, isMissing, read, toPart, build, splitMessage }: PartsCall<S, P>,
  budget: ChatToolBudget,
  listChars: number,
  signal: AbortSignal,
): Promise<{ kind: "ok"; content: string; read: S[]; notSent: string[]; calls: number; cut?: ChatReadCut } | PartsRefused | NothingFits> {
  const stepChars = budget.stepChars ?? Infinity;
  const callChars = Math.min(listChars, stepChars);
  const sent: (P | NotFoundPart)[] = [];
  const results: S[] = [];
  let called = 0;
  let size = 0;
  let stopAt = ids.length;
  let stopCause: "split" | ChatReadCut | undefined;
  let code: string | undefined;
  let refusal: { content: string; reason: ChatFailedReason; error: CallToolResult } | undefined;
  for (let i = 0; i < ids.length; i++) {
    const last = results.at(-1);
    if (last !== undefined && isMissing?.(ids[i]!, last)) {
      sent.push({ id: ids[i]!, code: "section_not_found" });
      continue;
    }
    const extra = beyond !== undefined && i >= beyond.from;
    if (extra && (size >= beyond.chars || !beyond.allowed())) {
      stopAt = i;
      stopCause = "split";
      break;
    }
    if (called === budget.calls) {
      stopAt = i;
      stopCause = "calls";
      break;
    }
    // Never before the first: a call that was let through brings at least one part.
    if (i > 0 && budget.timeUp?.()) {
      stopAt = i;
      stopCause = "time";
      break;
    }
    throwIfStopped(signal);
    const id = ids[i]!;
    const r = await read(id);
    called += 1;
    let part: P | NotFoundPart;
    let structured: S | undefined;
    if (r.isError) {
      const e = r.structuredContent as unknown as ToolErrorFields;
      if (e.code === "section_not_found") part = { id, code: "section_not_found" };
      else if (i === 0) {
        refusal = { content: toolErrorContent(e), reason: failedReasonFor(e.code), error: r };
        break;
      } else {
        stopAt = i;
        stopCause = "split";
        code = e.code;
        break;
      }
    } else {
      structured = r.structuredContent as unknown as S;
      part = toPart(structured);
    }
    const withThis = structured === undefined ? results : [...results, structured];
    const max = results.length === 0 ? Math.min(budget.chars, stepChars) : Math.min(callChars, extra ? beyond.chars : budget.chars);
    const rest = ids.slice(i + 1);
    const missing = rest.filter(next => structured !== undefined && isMissing?.(next, structured) === true);
    const measured = build({
      parts: [...sent, part, ...missing.map(next => ({ id: next, code: "section_not_found" as const }))],
      read: withThis,
      notSent: [...rest.filter(next => !missing.includes(next)), ...later],
      more: MORE_RESERVE,
      code: CODE_RESERVE,
    });
    if (measured.length > max) {
      if (results.length === 0) return { kind: stepChars < budget.chars ? "held_back" : "budget_exhausted" };
      stopAt = i;
      // Cut by the per-call size, the section can still fit a later call of its own; cut by what is left of the question, it never will.
      stopCause = extra || callChars < budget.chars ? "split" : "room";
      break;
    }
    size = measured.length;
    sent.push(part);
    if (structured !== undefined) results.push(structured);
  }
  const lastRead = results.at(-1);
  const notSent = [...ids.slice(stopAt), ...later].filter(id => lastRead === undefined || isMissing?.(id, lastRead) !== true);
  const cause = called === budget.calls ? "calls" : stopCause;
  const over = cause === "split" ? undefined : cause;
  const lastPageCut = (over === "calls" || over === "time") && sent.some(s => "truncated" in s && s.truncated);
  const more = notSent.length > 0 ? (over === undefined ? splitMessage : lastPageCut ? cutTexts(over) : NOT_SENT_BUDGET[over]) : over !== undefined && lastPageCut ? TRUNCATED_BUDGET[over] : undefined;
  const content = build({ parts: sent, read: results, notSent, more, code });
  const cut = lastPageCut || notSent.length > 0 ? over : undefined;
  const outcome = refusal
    ? { kind: "refused" as const, ...refusal }
    : results.length === 0
      ? { kind: "refused" as const, content, reason: code === undefined ? ("section_not_found" as const) : failedReasonFor(code) }
      : { kind: "ok" as const, content, read: results, notSent, ...(cut === undefined ? {} : { cut }) };
  return {
    ...outcome,
    calls: called,
  };
}
