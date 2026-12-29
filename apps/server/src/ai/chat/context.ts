import type { ChatEditState, ChatNoteEditsDto, ChatUsageDto } from "@knotebook/shared";
import type { ChatWireMessage } from "../upstream.js";
import { truncateText } from "../../mcp/limits.js";
import type { ReferenceForModel } from "../../mcp/tools/list-note-references.js";
import { SUMMARY_INTRO, SUMMARY_STATES_INTRO } from "./condense-strings.js";
import { withoutReferenceId } from "./tools.js";

export const REFERENCES_INTRO = "These are the references the user added to this conversation (JSON):";
export const QUESTION_LINE = "The user's question:";
export const STEP0_READING_RESERVE = 8_000;
export const inaccessibleLine = (n: number) => `${n} more references you can't access right now.`;
export const notListedLine = (n: number) => `${n} more references were not listed; they can't be read in this question.`;
export const notListedLimitedLine = (n: number) => `${n} more references were not listed; search_notes and list_notes can still find the notes among them.`;

export interface Step0Block { text: string; chars: number; sent: ReferenceForModel[]; more: boolean }

/** `readable` must hold only what the asking user can read now: anything else is only counted, never named. `limited`: the question can search and read only its references. The block's length counts against what the question can read: `roomChars`. */
export function buildStep0Block(readable: readonly ReferenceForModel[], inaccessible: number, o: { referencesListChars: number; roomChars: number; limited?: boolean }): Step0Block | null {
  if (readable.length === 0 && inaccessible === 0) return null;
  const max = Math.min(o.referencesListChars, o.roomChars - Math.min(STEP0_READING_RESERVE, Math.floor(o.roomChars / 2)));
  const notListedText = o.limited === true ? notListedLimitedLine : notListedLine;
  const listed = readable.map(withoutReferenceId);
  const render = (items: readonly unknown[], notListed: number) =>
    [REFERENCES_INTRO, JSON.stringify(items), ...(inaccessible > 0 ? [inaccessibleLine(inaccessible)] : []), ...(notListed > 0 ? [notListedText(notListed)] : [])].join("\n");
  let kept = readable.length;
  while (kept > 0 && render(listed.slice(0, kept), readable.length - kept).length > max) kept -= 1;
  const text = render(listed.slice(0, kept), readable.length - kept);
  return { text, chars: text.length, sent: readable.slice(0, kept), more: kept < readable.length };
}

/** `outsideReferences`: the conversation is limited to its references and this note isn't one of them. */
export interface OpenNote { id: string; title: string; outsideReferences: boolean }

export function openNoteLine(n: OpenNote): string {
  const note = JSON.stringify({ noteId: n.id, title: truncateText(n.title).text });
  return `The user has this note open beside the conversation (JSON): ${note}. When they say "this note", they mean it, not one of the references.${n.outsideReferences ? " It isn't in this conversation's references, and the user limited the conversation to them, so it can't be used for this question: say so if they ask about it." : ""}`;
}

export function step0UserMessage(block: Step0Block | null, question: string, openNote: OpenNote | null = null): string {
  const before = [...(block === null ? [] : [block.text]), ...(openNote === null ? [] : [openNoteLine(openNote)])];
  return before.length === 0 ? question : [...before, QUESTION_LINE, question].join("\n");
}

/** What step0UserMessage adds to the list and the question. */
export const aroundQuestion = (hasReferences: boolean, openNote: OpenNote | null): string =>
  step0UserMessage(hasReferences ? { text: "", chars: 0, sent: [], more: false } : null, "", openNote);

/** `noteId` is null until the note is created, and again once it has been deleted for good. */
export interface StoredTurnNote { title: string; markdown: string; state: "draft" | "created" | "dropped"; noteId: string | null }
/** The changes an answer proposed to one note, by what has become of them. `title` null: the person can't open the note now, and then there is no `source`. `details`: what they were, see `withEditDetails`. */
export interface StoredTurnEdits { title: string | null; pending: number; applied: number; dropped: number; reverted: number; source?: { noteId: string; placeIds: readonly string[] }; details?: string }
/** `editsUntold`: the model isn't told about `edits`. They still make the message an answer. */
export interface StoredTurn { role: "user" | "assistant"; text: string; note?: StoredTurnNote; edits?: readonly StoredTurnEdits[]; editsUntold?: boolean }

export const NOTE_CUT_SENTENCE = "Only its end is shown above; say so if you rewrite it.";

function noteStateSentence(note: StoredTurnNote): string {
  if (note.state === "draft") return "The user has not created it yet.";
  if (note.state === "dropped") return "The user decided not to keep it.";
  return note.noteId === null ? "It was created and has since been deleted." : `It was created: /notes/${note.noteId}. The user may have changed it since.`;
}

export function noteLine(note: StoredTurnNote, cut = false): string {
  return `(The text above is the note "${note.title}" that you wrote with create_note. ${noteStateSentence(note)}${cut ? ` ${NOTE_CUT_SENTENCE}` : ""})`;
}

/** `e` as the person sees it now. */
export function storedTurnEdits(e: ChatNoteEditsDto): StoredTurnEdits {
  const count = (state: ChatEditState) => e.places.filter(p => p.state === state).length;
  const source = e.note === undefined ? {} : { source: { noteId: e.note.id, placeIds: e.places.map(p => p.id) } };
  return { ...source, title: e.note?.title ?? null, pending: count("pending"), applied: count("applied"), dropped: count("dropped"), reverted: count("reverted") };
}

export const EDIT_STATE_WORDS: Record<ChatEditState, string> = { applied: "applied", pending: "waiting", dropped: "not applied", reverted: "undone" };

export function editsLine(e: StoredTurnEdits): string {
  const total = e.pending + e.applied + e.dropped + e.reverted;
  const states = (["applied", "pending", "dropped", "reverted"] as const).map(s => [e[s], EDIT_STATE_WORDS[s]] as const);
  // As JSON, because someone else may have written the title: a line break in it would let it pass for text of its own.
  const where = e.title === null ? "a note the user can't open now" : JSON.stringify(truncateText(e.title).text);
  return `[You proposed ${total} ${total === 1 ? "change" : "changes"} to ${where}: ${states.filter(([n]) => n > 0).map(([n, state]) => `${n} ${state}`).join(", ")}${e.details === undefined ? "" : `.${e.details}`}]`;
}

/** For a note whose text went into the summary. */
function condensedNoteLine(note: StoredTurnNote): string {
  // The title as JSON: here the line stands in a user message, where a line break in it would let it pass for the user's own text.
  const wrote = `[You wrote the note ${JSON.stringify(truncateText(note.title).text)} with create_note. ${noteStateSentence(note)}`;
  if (note.state === "draft") return `${wrote} Its full text is no longer shown here. If the user asks to change it, say so and ask them to paste it or create it first.]`;
  return note.state === "created" && note.noteId !== null ? `${wrote} Read it again before you rewrite it.]` : `${wrote} Its full text is no longer shown here.]`;
}

const toldEdits = (t: StoredTurn): string[] => (t.editsUntold === true ? [] : (t.edits ?? []).map(editsLine));
const withoutDetails = (t: StoredTurn): StoredTurn => ({ ...t, edits: t.edits?.map(e => ({ ...e, details: undefined })) });
const editsLines = (t: StoredTurn): string => toldEdits(t).join("\n");
/** Without the lines about what has become of its note and changes: those go stale, and can hold titles of notes the person may lose access to. */
export const turnContent = (t: StoredTurn): string => [t.text, t.note?.markdown ?? ""].filter(s => s !== "").join("\n\n");
const turnText = (t: StoredTurn): string => [t.text, ...(t.note === undefined ? [] : [t.note.markdown, noteLine(t.note)]), editsLines(t)].filter(s => s !== "").join("\n\n");

type Measure = (s: string) => number;

/** The longest end of `text` that measures at most `max`. */
export function endOf(text: string, max: number, measure: Measure): string {
  let start = 0;
  for (let high = text.length; start < high; ) {
    const middle = (start + high) >> 1;
    if (measure(text.slice(middle)) <= max) high = middle;
    else start = middle + 1;
  }
  // Starting on the low half of a surrogate pair would send a lone surrogate, which model servers can't encode as UTF-8.
  const unit = text.charCodeAt(start);
  if (start > 0 && unit >= 0xdc00 && unit <= 0xdfff) start += 1;
  return text.slice(start);
}

/** Trimmed from the front, but the lines about the note or the changes are sent whole or not at all: their tail alone would mean nothing. */
function trimmedAnswer(t: StoredTurn, max: number, measure: Measure): string {
  const full = turnText(t);
  if (measure(full) <= max) return full;
  if (t.note === undefined) {
    const lines = editsLines(t);
    if (lines === "") return endOf(full, max, measure);
    if (measure(lines) > max && t.edits!.some(e => e.details !== undefined)) return trimmedAnswer(withoutDetails(t), max, measure);
    return measure(lines) > max ? "" : endOf(full, max, measure).trimStart();
  }
  const end = `${t.note.markdown}\n\n${noteLine(t.note)}`;
  if (measure(end) <= max) return endOf(full, max, measure);
  const line = noteLine(t.note, true);
  if (measure(line) > max) return "";
  const kept = endOf(t.note.markdown, max - measure(`\n\n${line}`), measure);
  return kept === "" ? line : `${kept}\n\n${line}`;
}

export type SeqTurn = StoredTurn & { seq: number };
/** Stands for the messages from `fromSeq` to `throughSeq`; earlier ones were too long to include. `atSeq`: the newest message when it was made. */
export interface StoredSummary { fromSeq: number; throughSeq: number; text: string; atSeq: number }

/** As much of a message as decides what can be condensed. */
export interface TurnOutline { seq: number; role: string; text: string; note?: object; edits?: readonly unknown[] }
const isAnswer = (t: TurnOutline): boolean => t.role === "assistant" && (t.text !== "" || t.note !== undefined || (t.edits ?? []).length > 0);

/** Each question with what follows it. */
export function exchangesOf<T extends TurnOutline>(turns: readonly T[]): T[][] {
  const out: T[][] = [];
  for (const t of turns) {
    if (t.role === "user" || out.length === 0) out.push([t]);
    else out.at(-1)!.push(t);
  }
  return out;
}

/** The start of what is never condensed or left out: the last question with anything in its answer, and the unanswered ones after it. */
function latestFromSeq(turns: readonly TurnOutline[]): number {
  const exchanges = exchangesOf(turns);
  const answered = exchanges.findLast(e => e.some(isAnswer));
  return (answered ?? exchanges[0])?.[0]!.seq ?? 0;
}

export function condensableTurns<T extends TurnOutline>(turns: readonly T[], summary: StoredSummary | null): T[] {
  const latest = latestFromSeq(turns);
  return turns.filter(t => t.seq > (summary?.throughSeq ?? 0) && t.seq < latest);
}

const SUMMARY_STATES_MAX = 10;

function summaryLines(summary: StoredSummary, turns: readonly StoredTurn[]): string {
  const states = turns.flatMap(t => [...(t.note === undefined ? [] : [condensedNoteLine(t.note)]), ...toldEdits(withoutDetails(t))]).slice(-SUMMARY_STATES_MAX);
  // As JSON, so that a line break in it can't start a line that passes for the user's own.
  return [SUMMARY_INTRO, JSON.stringify(summary.text), ...(states.length === 0 ? [] : [SUMMARY_STATES_INTRO, ...states]), QUESTION_LINE].join("\n");
}

/**
 * The summary, if any, and the messages after it. What doesn't fit into `max` is left out from the oldest question on, each with its answer;
 * the latest one stays, with its answer trimmed from the front if it must be. Of the unanswered questions after it, only the newest is sure to stay.
 * `keepFree`: how much of `max` to leave unused by leaving out older questions; the latest answer isn't trimmed for it.
 * `omittedThroughSeq`: the newest message left out before the latest answered question.
 */
export function buildCondensedHistory(
  turns: readonly SeqTurn[],
  o: { max: number; keepFree?: number; measure(s: string): number; summary: StoredSummary | null },
): { messages: ChatWireMessage[]; omittedThroughSeq: number | null } {
  const { summary, measure } = o;
  const through = summary?.throughSeq ?? 0;
  const latest = latestFromSeq(turns);
  const lines = summary === null ? null : summaryLines(summary, turns.filter(t => t.seq <= through));
  let room = o.max - (lines === null ? 0 : measure(`${lines}\n`));

  const older: Array<{ throughSeq: number; messages: ChatWireMessage[]; size: number }> = [];
  const kept: ChatWireMessage[] = [];
  let latestAnswer: SeqTurn | undefined;
  for (const [question, ...answers] of exchangesOf(turns.filter(t => t.seq > through))) {
    // An answer goes in only with its question: alone it reads as the reply to whatever question comes before it.
    if (question!.role !== "user") continue;
    const answer = answers.find(t => turnText(t) !== "");
    const asked: ChatWireMessage = { role: "user", content: question!.text };
    if (question!.seq < latest) {
      const messages: ChatWireMessage[] = [asked, ...(answer === undefined ? [] : [{ role: "assistant" as const, content: turnText(answer) }])];
      older.push({ throughSeq: answers.at(-1)?.seq ?? question!.seq, messages, size: messages.reduce((n, m) => n + measure(m.content!), 0) });
      continue;
    }
    kept.push(asked);
    room -= measure(asked.content);
    latestAnswer ??= answer;
  }
  // Each failed try adds a question. Sent without a limit, they could fill the request by themselves, and then every later try would fail too.
  const answerSize = latestAnswer === undefined ? 0 : measure(turnText(latestAnswer));
  const firstUnanswered = latestAnswer === undefined ? 0 : 1;
  while (room < answerSize && kept.length > firstUnanswered + 1) room += measure(kept.splice(firstUnanswered, 1)[0]!.content!);
  if (latestAnswer !== undefined) {
    const text = trimmedAnswer(latestAnswer, room, measure);
    // Only the first of them has an answer.
    if (text !== "") kept.splice(1, 0, { role: "assistant", content: text });
    room -= measure(text);
  }
  room -= o.keepFree ?? 0;
  let first = older.length;
  while (first > 0 && older[first - 1]!.size <= room) room -= older[--first]!.size;

  const messages = [...older.slice(first).flatMap(e => e.messages), ...kept];
  if (lines !== null) {
    // Not a message of its own: some models' chat templates refuse two user messages in a row.
    const [question, ...rest] = messages;
    messages.splice(0, messages.length, { role: "user", content: `${lines}\n${question?.content ?? ""}` }, ...rest);
  }
  return { messages, omittedThroughSeq: first === 0 ? null : older[first - 1]!.throughSeq };
}

/** `single`: there is only the latest question. `done`: all before it is in the summary. */
export function condenseState(turns: readonly TurnOutline[], summary: StoredSummary | null): ChatUsageDto["condense"] {
  if (condensableTurns(turns, summary).length > 0) return "ready";
  return summary === null ? "single" : "done";
}
