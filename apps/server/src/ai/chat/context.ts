import type { ChatWireMessage } from "../upstream.js";
import type { ReferenceForModel } from "../../mcp/tools/list-note-references.js";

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
  const render = (items: readonly ReferenceForModel[], notListed: number) =>
    [REFERENCES_INTRO, JSON.stringify(items), ...(inaccessible > 0 ? [inaccessibleLine(inaccessible)] : []), ...(notListed > 0 ? [notListedText(notListed)] : [])].join("\n");
  let kept = readable.length;
  while (kept > 0 && render(readable.slice(0, kept), readable.length - kept).length > max) kept -= 1;
  const text = render(readable.slice(0, kept), readable.length - kept);
  return { text, chars: text.length, sent: readable.slice(0, kept), more: kept < readable.length };
}

export function step0UserMessage(block: Step0Block | null, question: string): string {
  return block === null ? question : `${block.text}\n${QUESTION_LINE}\n${question}`;
}

export interface StoredTurn { role: "user" | "assistant"; text: string }

/** Earlier non-empty turns, newest pair always kept (answer trimmed from the front), then older question-and-answer pairs whole, newest first, returned oldest first. */
export function buildChatHistory(turns: readonly StoredTurn[], historyChars: number): ChatWireMessage[] {
  const kept = turns.filter(t => t.text !== "");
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
      let start = Math.max(0, a.text.length - Math.max(0, historyChars - q.text.length));
      // Starting on the low half of a surrogate pair would send a lone surrogate, which model servers can't encode as UTF-8.
      const unit = a.text.charCodeAt(start);
      if (start > 0 && unit >= 0xdc00 && unit <= 0xdfff) start += 1;
      const text = a.text.slice(start);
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
