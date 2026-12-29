import type { ChatEditState, ChatNoteEditsDto } from "@knotebook/shared";
import type { ChatWireMessage } from "../upstream.js";
import { truncateText } from "../../mcp/limits.js";
import type { ReferenceForModel } from "../../mcp/tools/list-note-references.js";
import { withoutReferenceId } from "./tools.js";

export const REFERENCES_INTRO = "These are the references the user added to this conversation (JSON):";
export const QUESTION_LINE = "The user's question:";
export const STEP0_READING_RESERVE = 8_000;
export const inaccessibleLine = (n: number) => `${n} more references you can't access right now.`;
export const notListedLine = (n: number) => `${n} more references were not listed; they can't be read in this question.`;
export const notListedLimitedLine = (n: number) => `${n} more references were not listed; search_notes and list_notes can still find the notes among them.`;

export interface Step0Block { text: string; chars: number; sent: ReferenceForModel[]; more: boolean }

/** `readable` must hold only what the asking user can read now: anything else is only counted, never named. `limited`: the question can search and read only its references. The block's length counts against the per-question read total. */
export function buildStep0Block(readable: readonly ReferenceForModel[], inaccessible: number, o: { referencesListChars: number; toolResultChars: number; limited?: boolean }): Step0Block | null {
  if (readable.length === 0 && inaccessible === 0) return null;
  const max = Math.min(o.referencesListChars, o.toolResultChars - STEP0_READING_RESERVE);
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

/** `noteId` is null until the note is created, and again once it has been deleted for good. */
export interface StoredTurnNote { title: string; markdown: string; state: "draft" | "created" | "dropped"; noteId: string | null }
/** The changes an answer proposed to one note, by what has become of them. `title` null: the person can't open the note now, and then there is no `source`. `details`: what they were, see `withEditDetails`. */
export interface StoredTurnEdits { title: string | null; pending: number; applied: number; dropped: number; reverted: number; source?: { noteId: string; placeIds: readonly string[] }; details?: string }
export interface StoredTurn { role: "user" | "assistant"; text: string; note?: StoredTurnNote; edits?: readonly StoredTurnEdits[] }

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

const editsLines = (t: StoredTurn): string => (t.edits ?? []).map(editsLine).join("\n");
const turnText = (t: StoredTurn): string => [t.text, ...(t.note === undefined ? [] : [t.note.markdown, noteLine(t.note)]), editsLines(t)].filter(s => s !== "").join("\n\n");

/** The last `max` characters. */
function endOf(text: string, max: number): string {
  let start = Math.max(0, text.length - Math.max(0, max));
  // Starting on the low half of a surrogate pair would send a lone surrogate, which model servers can't encode as UTF-8.
  const unit = text.charCodeAt(start);
  if (start > 0 && unit >= 0xdc00 && unit <= 0xdfff) start += 1;
  return text.slice(start);
}

/** Trimmed from the front, but the lines about the note or the changes are sent whole or not at all: their tail alone would mean nothing. */
function trimmedAnswer(t: StoredTurn, max: number): string {
  const full = turnText(t);
  if (full.length <= max) return full;
  if (t.note === undefined) {
    const lines = editsLines(t);
    if (lines === "") return endOf(full, max);
    if (lines.length > max && t.edits!.some(e => e.details !== undefined)) return trimmedAnswer({ ...t, edits: t.edits!.map(e => ({ ...e, details: undefined })) }, max);
    return lines.length > max ? "" : endOf(full, max).trimStart();
  }
  const end = `${t.note.markdown}\n\n${noteLine(t.note)}`;
  if (end.length <= max) return endOf(full, max);
  const line = noteLine(t.note, true);
  if (line.length > max) return "";
  const kept = endOf(t.note.markdown, max - line.length - 2);
  return kept === "" ? line : `${kept}\n\n${line}`;
}

/** Earlier non-empty turns, newest pair always kept (answer trimmed from the front), then older question-and-answer pairs whole, newest first, returned oldest first. */
export function buildChatHistory(turns: readonly StoredTurn[], historyChars: number): ChatWireMessage[] {
  const kept = turns.map(t => ({ role: t.role, text: turnText(t), turn: t })).filter(t => t.text !== "");
  if (kept.length === 0) return [];
  let lastUser = -1;
  for (let i = kept.length - 1; i >= 0; i--) if (kept[i]!.role === "user") { lastUser = i; break; }
  const out: StoredTurn[] = [];
  let used = 0;
  let olderEnd = kept.length;
  if (lastUser >= 0) {
    const q = kept[lastUser]!;
    const a = kept[lastUser + 1];
    out.push(q);
    used += q.text.length;
    if (a !== undefined) {
      const text = trimmedAnswer(a.turn, historyChars - q.text.length);
      if (text !== "") {
        out.push({ role: "assistant", text });
        used += text.length;
      }
    }
    olderEnd = lastUser;
  }
  const older: StoredTurn[] = [];
  for (let i = olderEnd - 1; i >= 0; ) {
    const t = kept[i]!;
    // An answer goes in only with its question: alone it reads as the reply to whatever question comes before it.
    const unit = t.role === "assistant" ? (i > 0 && kept[i - 1]!.role === "user" ? [kept[i - 1]!, t] : []) : [t];
    const size = unit.reduce((n, m) => n + m.text.length, 0);
    if (used + size > historyChars) break;
    older.unshift(...unit);
    used += size;
    i -= Math.max(unit.length, 1);
  }
  return [...older, ...out].map(t => ({ role: t.role, content: t.text }));
}
