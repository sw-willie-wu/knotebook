import type { ChatEditReason, ChatWriteChoice, ChatWriteMode } from "@knotebook/shared";
import { graphemeCount, NAME_CHARS_MAX, normalized, occurrences, questionNames } from "../chat/notes/place.js";

export type NoteEditsDecision = { automatic: true } | { automatic: false; reason: ChatEditReason | null };

/** `own`: the person's own note, in no group. The hourly limit is for the caller to charge, once this says automatic. */
export function decideNoteEdits(i: {
  mode: ChatWriteMode;
  choices: { own: ChatWriteChoice; shared: ChatWriteChoice };
  own: boolean;
  siteAllowsShared: boolean;
  pointedAt: boolean;
}): NoteEditsDecision {
  const choice = i.mode === "custom" ? (i.own ? i.choices.own : i.choices.shared) : i.mode;
  // Compared with "auto" rather than "ask", so that a value this version doesn't know never writes.
  if (choice !== "auto") return { automatic: false, reason: null };
  if (!i.own && !i.siteAllowsShared) return { automatic: false, reason: "site_off" };
  if (!i.pointedAt) return { automatic: false, reason: "not_named" };
  return { automatic: true };
}

// Shorter titles ("Plan", "會議") are also ordinary words of a question.
const UNQUOTED_TITLE_MIN = 5;
const QUOTES = [["「", "」"], ["『", "』"], ["《", "》"], ["〈", "〉"], ["“", "”"], ['"', '"']] as const;

/** Both already normalized. */
function quotes(question: string, title: string): boolean {
  return occurrences(question, title).some(at => {
    const before = question.slice(0, at).trimEnd();
    const after = question.slice(at + title.length).trimStart();
    // A straight quote looks the same at both ends: only an odd one opens, so the words between two quoted ones aren't quoted.
    return QUOTES.some(([open, close]) => before.endsWith(open) && after.startsWith(close) && (open !== close || occurrences(before, open).length % 2 === 1));
  });
}

/**
 * Whether the person themselves pointed at this note: it is open beside the conversation, among its references, or named in the question.
 * `question` must be only what they typed: the message sent to the model also holds titles, which other people choose.
 * `visibleTitles`: the titles of all the notes they can see, this one included. `referenceNoteIds` is lower-case, as in `ChatScope`.
 */
export function pointsAtNote(i: {
  note: { id: string; title: string; own: boolean };
  openNoteId: string | null;
  referenceNoteIds: ReadonlySet<string>;
  question: string;
  visibleTitles: readonly string[];
}): boolean {
  const { note, question } = i;
  const id = note.id.toLowerCase();
  if (i.openNoteId?.toLowerCase() === id || i.referenceNoteIds.has(id)) return true;
  if (note.title.length > NAME_CHARS_MAX) return false;
  const title = normalized(note.title);
  if (title === "") return false;
  const titles = i.visibleTitles.filter(t => t.length <= NAME_CHARS_MAX);
  if (titles.filter(t => normalized(t) === title).length > 1) return false;
  if (quotes(normalized(question), title)) return true;
  return note.own && graphemeCount(title) >= UNQUOTED_TITLE_MIN && questionNames(question, note.title, titles);
}
