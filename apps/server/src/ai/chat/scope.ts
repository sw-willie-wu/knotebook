import { eq } from "drizzle-orm";
import type { NoteReferenceDto } from "@knotebook/shared";
import type { Db } from "../../db/index.js";
import { uploads } from "../../db/schema.js";
import { CHAT_TOOL_NAMES, type ChatToolName } from "./tools.js";

/** What one question of a conversation limited to its references may read. Lower-case ids. */
export interface ChatScope { noteIds: ReadonlySet<string>; itemIds: ReadonlySet<string> }

export function chatScopeOf(references: readonly NoteReferenceDto[]): ChatScope {
  const noteIds = new Set<string>();
  const itemIds = new Set<string>();
  for (const r of references) {
    if (!r.accessible) continue;
    if (r.kind === "note") noteIds.add(r.noteId.toLowerCase());
    else if (r.kind === "file") itemIds.add(r.itemId.toLowerCase());
  }
  return { noteIds, itemIds };
}

/** What `inScope` checks for each tool; `false`: not offered in a limited conversation. A new chat tool doesn't compile until it has a line here. */
export const LIMITED_TOOLS = {
  search_notes: "filter",
  list_notes: "filter",
  read_note_outline: "note",
  read_note_section: "note",
  // Everything it returns is either in the list before the question already or outside the scope.
  list_note_references: false,
  read_note_attachment: "file",
} as const satisfies Record<ChatToolName, "filter" | "note" | "file" | false>;

/** `scope` null: all notes. Empty when a limited question has nothing it could read. */
export function chatToolNames(o: { hasExtractor: boolean; scope: ChatScope | null }): ChatToolName[] {
  const { scope } = o;
  const available = CHAT_TOOL_NAMES.filter(n => n !== "read_note_attachment" || o.hasExtractor);
  if (scope === null) return available;
  if (scope.noteIds.size === 0 && (scope.itemIds.size === 0 || !o.hasExtractor)) return [];
  return available.filter(n => LIMITED_TOOLS[n] !== false);
}

/** `args` already passed the tool's schema. A "filter" tool is always in scope: the executor hands it the ids to search in. */
export async function inScope(db: Db, tool: ChatToolName, args: Record<string, unknown>, scope: ChatScope): Promise<boolean> {
  const rule = LIMITED_TOOLS[tool];
  if (rule === false) return false;
  if (rule === "filter") return true;
  const id = (key: string) => (args[key] as string | undefined)?.toLowerCase();
  const noteId = id("note_id");
  if (rule === "note") return noteId !== undefined && scope.noteIds.has(noteId);
  if (noteId !== undefined && !scope.noteIds.has(noteId)) return false;
  const itemId = id("space_item_id");
  if (itemId !== undefined) return scope.itemIds.has(itemId);
  const uploadId = id("upload_id");
  if (uploadId === undefined) return false;
  // The reader also serves an upload of another note the person can read, so the upload's own note decides here, not `note_id`.
  const [upload] = await db.select({ noteId: uploads.noteId }).from(uploads).where(eq(uploads.id, uploadId));
  return upload !== undefined && scope.noteIds.has(upload.noteId);
}
