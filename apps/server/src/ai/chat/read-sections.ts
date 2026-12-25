import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ChatFailedReason } from "@knotebook/shared";
import { truncateText } from "../../mcp/limits.js";
import type { ChatToolBudget } from "./loop.js";
import { refusalContent } from "./strings.js";
import { NOT_SENT_BUDGET, NOT_SENT_SPLIT, sectionsResult, toSectionEntry, TRUNCATED_BUDGET, type SectionsResultPart } from "./tools.js";

export const OFFSET_NEEDS_ONE_ID_MESSAGE = "`offset` can only be given with exactly one id in `section_ids`.";
export const BOTH_SECTION_FORMS_MESSAGE = "Give `section_ids` or `section_id`, not both.";
export interface ReadSectionsArgs { note_id: string; section_ids: string[]; offset?: number }
export type SectionReader = (args: { note_id: string; section_id: string; offset?: number }) => Promise<CallToolResult>;
export type ReadSectionsOutcome =
  | { kind: "ok"; content: string; count: number; calls: number }
  | { kind: "refused"; content: string; reason: ChatFailedReason; calls: number }
  | { kind: "budget_exhausted" };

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

export interface ToolErrorFields { code: string; message: string }

export function failedReasonFor(code: string): ChatFailedReason {
  if (code === "not_found" || code === "too_many_requests" || code === "section_not_found") return code;
  return code === "invalid_body" ? "invalid_arguments" : "internal";
}

export function toolErrorContent(e: ToolErrorFields): string {
  return refusalContent(e.code, truncateText(e.message).text);
}

// The longest `more` and stop code are measured in, so whichever one the result ends up with stays within the size it was checked against.
const MORE_RESERVE = [NOT_SENT_BUDGET, TRUNCATED_BUDGET].join(" ");
const CODE_RESERVE = "too_many_requests";

type SectionStructured = Parameters<typeof toSectionEntry>[0] & { lastEdited: unknown };

export async function runReadSections(
  args: ReadSectionsArgs,
  read: SectionReader,
  budget: ChatToolBudget,
  listChars: number,
  ignored: readonly string[],
  signal: AbortSignal,
): Promise<ReadSectionsOutcome> {
  const ids = [...new Set(args.section_ids)];
  if (args.offset !== undefined && ids.length !== 1) {
    return { kind: "refused", content: refusalContent("invalid_arguments", OFFSET_NEEDS_ONE_ID_MESSAGE), reason: "invalid_arguments", calls: 0 };
  }
  const sent: SectionsResultPart[] = [];
  let count = 0;
  let called = 0;
  let lastEdited: unknown;
  let stopAt = ids.length;
  let stopCause: "split" | "budget" | undefined;
  let code: string | undefined;
  let refusal: { content: string; reason: ChatFailedReason } | undefined;
  for (let i = 0; i < ids.length; i++) {
    if (called === budget.calls) {
      stopAt = i;
      stopCause = "budget";
      break;
    }
    throwIfStopped(signal);
    const id = ids[i]!;
    const r = await read({ note_id: args.note_id, section_id: id, ...(args.offset !== undefined ? { offset: args.offset } : {}) });
    called += 1;
    let part: SectionsResultPart;
    let edited = lastEdited;
    if (r.isError) {
      const e = r.structuredContent as unknown as ToolErrorFields;
      if (e.code === "section_not_found") part = { id, code: "section_not_found" };
      else if (i === 0) {
        refusal = { content: toolErrorContent(e), reason: failedReasonFor(e.code) };
        break;
      } else {
        stopAt = i;
        stopCause = "split";
        code = e.code;
        break;
      }
    } else {
      const s = r.structuredContent as unknown as SectionStructured;
      part = toSectionEntry(s);
      edited ??= s.lastEdited;
    }
    const max = count === 0 ? budget.chars : Math.min(listChars, budget.chars);
    const measured = sectionsResult({ noteId: args.note_id, sections: [...sent, part], notSent: ids.slice(i + 1), more: MORE_RESERVE, code: CODE_RESERVE, lastEdited: edited, ignored });
    if (measured.length > max) {
      if (count === 0) return { kind: "budget_exhausted" };
      stopAt = i;
      // Cut by the per-call size, the section can still fit a later call of its own; cut by what is left of the question, it never will.
      stopCause = listChars < budget.chars ? "split" : "budget";
      break;
    }
    sent.push(part);
    lastEdited = edited;
    if ("markdown" in part) count += 1;
  }
  const notSent = ids.slice(stopAt);
  const cause = called === budget.calls ? "budget" : stopCause;
  const lastPageCut = called === budget.calls && sent.some(s => "truncated" in s && s.truncated);
  const budgetMore = lastPageCut ? [NOT_SENT_BUDGET, TRUNCATED_BUDGET].join(" ") : NOT_SENT_BUDGET;
  const more = notSent.length > 0 ? (cause === "budget" ? budgetMore : NOT_SENT_SPLIT) : lastPageCut ? TRUNCATED_BUDGET : undefined;
  const content = sectionsResult({ noteId: args.note_id, sections: sent, notSent, more, code, lastEdited, ignored });
  const outcome = refusal
    ? { kind: "refused" as const, ...refusal }
    : count === 0
      ? { kind: "refused" as const, content, reason: code === undefined ? ("section_not_found" as const) : failedReasonFor(code) }
      : { kind: "ok" as const, content, count };
  return {
    ...outcome,
    calls: called,
  };
}
