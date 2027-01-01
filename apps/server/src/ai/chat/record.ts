import { SITE_LIMITS, type ChatToolDisplay, type SearchGroupKind } from "@knotebook/shared";
import { escapedLength, truncateText } from "../../mcp/limits.js";
import { createFileReads, type FileRead, type StoredFileRead } from "./file-reads.js";

type DisplayOf<K extends ChatToolDisplay["kind"]> = Extract<ChatToolDisplay, { kind: K }>;
type Unreadable = Pick<DisplayOf<"attachment">, "readable" | "reason">;

/** Ids and numbers only: titles and file names are looked up for the reader each time the conversation is loaded. A null file id loads as a file that can't be opened. */
export type StoredRead =
  | DisplayOf<"conversation_references">
  | DisplayOf<"search">
  | DisplayOf<"list">
  | DisplayOf<"failed">
  | { kind: "outline" | "section"; noteId: string }
  | { kind: "sections"; noteId: string; count: number }
  | Omit<DisplayOf<"references">, "title">
  | ({ kind: "search_file"; noteId: string | null; query: string; count: number } & ({ uploadId: string | null } | { itemId: string | null }))
  | ({ kind: "attachment"; noteId: string; uploadId: string | null } & Unreadable)
  | ({ kind: "reference_file"; noteId: string | null; itemId: string | null } & Unreadable);
export type StoredRow = { step: number } & ({ text: string } | StoredRead);
/** `cut.reads`: how many reads were left out, pages of a note list in a row counted once. `files` holds the files read, also when their rows were left out, as far as they fit in RECORD_JSON_MAX; a record from before it was kept has none. `searchCut`: the kinds that were never fully searched, kept also when the row of the search was left out. */
export interface StoredReadRecord { rows: StoredRow[]; cut?: { reads: number }; files?: StoredFileRead[]; searchCut?: SearchGroupKind[] }

/** Both are also in ai_messages_read_record_chk. A question can have more rows than this only by reading text with a model that has a context size, or with reads refused after its allowance ran out. */
export const RECORD_ROWS_MAX = SITE_LIMITS.aiChatMaxToolCalls.max + SITE_LIMITS.aiChatMaxSteps.max;
export const RECORD_JSON_MAX = 100_000;
/** Counted as JSON writes them, so that text full of line breaks stays within RECORD_JSON_MAX too. */
export const RECORD_TEXT_MAX = SITE_LIMITS.aiChatStepTextChars.max;

export interface ChatRecorder {
  delta(step: number, text: string): void;
  read(step: number, display: ChatToolDisplay, fileId?: string, fileRead?: FileRead): void;
  /** `answer` is the text as it will be stored. */
  finish(answer: string, searchCut?: readonly SearchGroupKind[]): StoredReadRecord | null;
}

// Postgres takes neither in jsonb nor U+0000 in text, and a refused write would lose the answer with it.
export const storable = (s: string): string => s.replaceAll("\u0000", "").replace(/\p{Surrogate}/gu, "\uFFFD");

/** Postgres writes a space after each comma and colon of a jsonb value. */
function jsonbLength(value: unknown): number {
  const spaces = (v: unknown): number => {
    if (typeof v !== "object" || v === null) return 0;
    const inside = Object.values(v);
    return Math.max(0, inside.length - 1) + (Array.isArray(v) ? 0 : inside.length) + inside.reduce((n: number, x) => n + spaces(x), 0);
  };
  return JSON.stringify(value).length + spaces(value);
}

function storedRead(display: ChatToolDisplay, fileId: string | undefined): StoredRead | null {
  switch (display.kind) {
    case "search":
      return { ...display, query: storable(display.query) };
    case "search_file": {
      const id = fileId?.toLowerCase() ?? null;
      return { kind: "search_file", noteId: display.noteId?.toLowerCase() ?? null, query: storable(display.query), count: display.count, ...(display.source === "attachment" ? { uploadId: id } : { itemId: id }) };
    }
    case "conversation_references":
    case "list":
    case "failed":
      return display;
    case "outline":
    case "section":
      return { kind: display.kind, noteId: display.noteId.toLowerCase() };
    case "sections":
      return { kind: "sections", noteId: display.noteId.toLowerCase(), count: display.count };
    case "references": {
      const { title: _title, ...rest } = display;
      return { ...rest, noteId: display.noteId.toLowerCase() };
    }
    case "attachment":
      return { kind: "attachment", noteId: display.noteId.toLowerCase(), uploadId: fileId?.toLowerCase() ?? null, readable: display.readable, ...(display.reason ? { reason: display.reason } : {}) };
    case "reference_file":
      return { kind: "reference_file", noteId: display.noteId?.toLowerCase() ?? null, itemId: fileId?.toLowerCase() ?? null, readable: display.readable, ...(display.reason ? { reason: display.reason } : {}) };
    // `no_references` is stored as without_references.
    default:
      return null;
  }
}

/** Fed with the events the asker is sent, in order, so that nothing they weren't shown is stored. */
export function createChatRecorder(): ChatRecorder {
  const rows: StoredRow[] = [];
  const files = createFileReads();
  let room = RECORD_TEXT_MAX;
  let cut: { reads: number } | undefined;
  let afterList = false;
  // Not a row yet: the text of the last step is the answer, unless none is stored.
  let pending = { step: 0, text: "" };

  const add = (row: StoredRow, chars: number): boolean => {
    if (cut !== undefined || rows.length === RECORD_ROWS_MAX || chars > room) {
      cut ??= { reads: 0 };
      return false;
    }
    rows.push(row);
    room -= chars;
    return true;
  };
  const flush = (): void => {
    const text = storable(pending.text);
    const { step } = pending;
    pending = { step, text: "" };
    if (text.trim() === "") return;
    afterList = false;
    const fitted = truncateText(text, room);
    if (fitted.text.trim() !== "") add({ step, text: fitted.text }, escapedLength(fitted.text));
    if (fitted.truncated) cut ??= { reads: 0 };
  };

  return {
    delta(step, text) {
      if (step !== pending.step) {
        flush();
        pending = { step, text: "" };
      }
      pending.text += text;
    },
    read(step, display, fileId, fileRead) {
      flush();
      if (fileRead !== undefined && fileId !== undefined && (display.kind === "attachment" || display.kind === "reference_file")) {
        files.add({ source: display.kind === "attachment" ? "upload" : "item", id: fileId.toLowerCase(), noteId: display.noteId?.toLowerCase() ?? null }, fileRead);
      }
      const read = storedRead(display, fileId);
      if (read === null) return;
      const samePages = read.kind === "list" && afterList;
      afterList = read.kind === "list";
      if (!add({ step, ...read }, "query" in read ? escapedLength(read.query) : 0) && !samePages) cut!.reads += 1;
    },
    finish(answer, searchCut = []) {
      if (answer === "") flush();
      if (rows.length === 0) return null;
      const record = { rows, ...(cut ? { cut } : {}), ...(searchCut.length > 0 ? { searchCut: [...searchCut] } : {}) };
      let left = RECORD_JSON_MAX - jsonbLength({ ...record, files: [] });
      const read = files.stored().filter(file => {
        const size = jsonbLength(file) + 2;
        if (size > left) return false;
        left -= size;
        return true;
      });
      return { ...record, ...(read.length > 0 ? { files: read } : {}) };
    },
  };
}
