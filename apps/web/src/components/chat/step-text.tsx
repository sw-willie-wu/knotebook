import type { ReactNode } from "react";
import type { TFunction } from "i18next";
import type { ChatFailedReason, ChatToolDisplay } from "@knotebook/shared";

const STEP_VALUE_STRIP_RE = /[\p{Cc}\u202A-\u202E\u2066-\u2069]/gu;

/** Titles, file names and queries can be written by anyone: no line breaks to fake another step, no bidi controls to reorder the sentence. */
export function cleanStepValue(s: string): string {
  return s.replace(STEP_VALUE_STRIP_RE, "");
}

// Values are spliced in after translation, so nothing in a value can be read as part of the template.
const SLOT_OPEN = String.fromCharCode(0xe000);
const SLOT_CLOSE = String.fromCharCode(0xe001);
const slot = (i: number) => `${SLOT_OPEN}${i}${SLOT_CLOSE}`;
const SLOT_RE = new RegExp(`${SLOT_OPEN}(\\d)${SLOT_CLOSE}`);

interface Sentence {
  template: string;
  values: readonly string[];
}

function sentence(template: string, values: readonly string[] = []): Sentence {
  return { template, values };
}

function valueAt(s: Sentence, slotIndex: string): string {
  return cleanStepValue(s.values[Number(slotIndex)] ?? "");
}

function noteTitle(title: string, t: TFunction): string {
  return cleanStepValue(title).trim() === "" ? t("note.titlePlaceholder") : title;
}

const FAILED_KEYS: Record<ChatFailedReason, string> = {
  not_found: "chat.step.failed.not_found",
  section_not_found: "chat.step.failed.section_not_found",
  too_many_requests: "chat.step.failed.too_many_requests",
  budget_exhausted: "chat.step.failed.budget_exhausted",
  internal: "chat.step.failed.internal",
  invalid_arguments: "chat.step.failed.request",
  unknown_tool: "chat.step.failed.request",
  out_of_scope: "chat.step.failed.out_of_scope",
};

const UNREADABLE_KEYS: Record<"pending" | "unsupported" | "failed", string> = {
  pending: "chat.step.attachmentUnreadable.pending",
  unsupported: "chat.step.attachmentUnreadable.unsupported",
  failed: "chat.step.attachmentUnreadable.failed",
};

const FILE_UNREADABLE_KEYS: Record<"pending" | "unsupported" | "failed", string> = {
  pending: "chat.step.fileUnreadable.pending",
  unsupported: "chat.step.fileUnreadable.unsupported",
  failed: "chat.step.fileUnreadable.failed",
};

interface ReferenceCounts {
  notes: number;
  files: number;
  links: number;
  inaccessible: number;
}

function referenceParts(c: ReferenceCounts, t: TFunction): string {
  const parts: string[] = [];
  if (c.notes > 0) parts.push(t("chat.step.part.notes", { count: c.notes }));
  if (c.files > 0) parts.push(t("chat.step.part.files", { count: c.files }));
  if (c.links > 0) parts.push(t("chat.step.part.links", { count: c.links }));
  if (c.inaccessible > 0) parts.push(t("chat.step.part.inaccessible", { count: c.inaccessible }));
  return parts.join(t("chat.step.partSeparator"));
}

type SearchDisplay = Extract<ChatToolDisplay, { kind: "search" }>;

/** A kind that wasn't fully searched has no exact number, and "none" for it would be untrue. */
function searchParts(d: SearchDisplay, t: TFunction): string {
  const cut = new Set<string>(d.incomplete ?? []);
  const part = (kind: "note" | "attachment" | "library", count: number | undefined): string[] => {
    if (!cut.has(kind)) return count === undefined ? [] : [t(`chat.step.found.${kind}`, { count })];
    return [count === undefined || count === 0 ? t(`chat.step.found.${kind}Cut`) : t(`chat.step.found.${kind}AtLeast`, { count })];
  };
  return [...part("note", d.count), ...part("attachment", d.attachments), ...part("library", d.library)].join(t("chat.step.foundSeparator"));
}

function has<K extends string>(map: Record<K, string>, key: unknown): key is K {
  return typeof key === "string" && Object.hasOwn(map, key);
}

/** null for a kind or reason this client doesn't know, and for an empty conversation list (the server sends no step for it). */
function sentenceOf(display: ChatToolDisplay, t: TFunction): Sentence | null {
  switch (display.kind) {
    case "conversation_references": {
      const parts = referenceParts(display, t);
      if (parts === "") return null;
      return sentence(t("chat.step.conversationReferences", { parts }) + (display.more ? t("chat.step.more") : ""));
    }
    case "references": {
      const parts = referenceParts(display, t);
      if (parts === "") return sentence(t("chat.step.referencesNone", { title: slot(0) }), [noteTitle(display.title, t)]);
      return sentence(t("chat.step.references", { title: slot(0), parts }) + (display.more ? t("chat.step.more") : ""), [noteTitle(display.title, t)]);
    }
    case "search":
      if (display.attachments !== undefined || display.library !== undefined || (display.incomplete ?? []).length > 0) {
        return sentence(t("chat.step.searchKinds", { query: slot(0), parts: searchParts(display, t) }), [display.query]);
      }
      return sentence(t("chat.step.search", { query: slot(0), count: display.count ?? 0 }), [display.query]);
    case "search_file":
      return sentence(t("chat.step.searchFile", { fileName: slot(0), query: slot(1), count: display.count }), [display.fileName, display.query]);
    case "list":
      return sentence(t("chat.step.list", { count: display.count }));
    case "outline":
      return sentence(t("chat.step.outline", { title: slot(0) }), [noteTitle(display.title, t)]);
    case "section":
      return sentence(t("chat.step.section", { title: slot(0) }), [noteTitle(display.title, t)]);
    case "sections":
      return sentence(t("chat.step.sections", { title: slot(0), count: display.count }), [noteTitle(display.title, t)]);
    case "attachment": {
      if (display.readable) return sentence(t("chat.step.attachment", { title: slot(0), fileName: slot(1) }), [noteTitle(display.title, t), display.fileName]);
      const key = has(UNREADABLE_KEYS, display.reason) ? UNREADABLE_KEYS[display.reason] : UNREADABLE_KEYS.failed;
      return sentence(t(key, { fileName: slot(0) }), [display.fileName]);
    }
    case "reference_file": {
      if (!display.readable) {
        const key = has(FILE_UNREADABLE_KEYS, display.reason) ? FILE_UNREADABLE_KEYS[display.reason] : FILE_UNREADABLE_KEYS.failed;
        return sentence(t(key, { fileName: slot(0) }), [display.fileName]);
      }
      if (display.noteId === null) return sentence(t("chat.step.conversationFile", { fileName: slot(0) }), [display.fileName]);
      return sentence(t("chat.step.referenceFile", { title: slot(0), fileName: slot(1) }), [noteTitle(display.title ?? "", t), display.fileName]);
    }
    // Said by the fixed line on the answer.
    case "no_references":
      return null;
    case "unavailable":
      return sentence(t(display.target === "note" ? "chat.step.unavailable.note" : display.readable ? "chat.step.unavailable.file" : "chat.step.unavailable.fileUnreadable"));
    case "failed":
      return has(FAILED_KEYS, display.reason) ? sentence(t(FAILED_KEYS[display.reason])) : null;
    default:
      return null;
  }
}

/** Null when there is no sentence for it. */
export function stepSentence(display: ChatToolDisplay, t: TFunction): ReactNode {
  const s = sentenceOf(display, t);
  if (s === null) return null;
  return s.template.split(SLOT_RE).map((part, i) => (i % 2 === 1 ? <bdi key={i}>{valueAt(s, part)}</bdi> : part));
}

/** The same sentence as plain text, each value between U+2068 and U+2069, the plain-text form of `<bdi>`. */
export function stepText(display: ChatToolDisplay, t: TFunction): string | null {
  const s = sentenceOf(display, t);
  if (s === null) return null;
  return s.template
    .split(SLOT_RE)
    .map((part, i) => (i % 2 === 1 ? `\u2068${valueAt(s, part)}\u2069` : part))
    .join("");
}
