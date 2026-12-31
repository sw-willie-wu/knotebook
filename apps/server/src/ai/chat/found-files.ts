import { givenId } from "./scope.js";
import type { FoundFile } from "./tools.js";

/** The files one question's searches found. Only these are looked at, so nothing is told about any other id. */
export function createFoundFiles() {
  const files = new Map<string, Pick<FoundFile, "source" | "noteId">>();
  return {
    add(found: readonly FoundFile[]): void {
      for (const { id, source, noteId } of found) files.set(id.toLowerCase(), { source, noteId });
    },
    sourceOf: (id: string): FoundFile["source"] | undefined => files.get(id.toLowerCase())?.source,
    /**
     * The arguments of read_note_attachment with a found file's id in the field for its kind, and with its note when that is missing.
     * `args` are the model's own, not checked yet; what they may read is checked afterwards, as for any other call.
     * `listed`: the files of the conversation's references, which are read without a note.
     */
    corrected(args: unknown, listed: ReadonlySet<string>): unknown {
      if (args === null || typeof args !== "object" || Array.isArray(args)) return args;
      const { upload_id: uploadId, space_item_id: itemId, note_id: noteId, ...rest } = args as Record<string, unknown>;
      const [id, another] = new Set([givenId(uploadId), givenId(itemId)].filter(v => v !== ""));
      const file = id === undefined || another !== undefined ? undefined : files.get(id);
      if (file === undefined) return args;
      const isUpload = file.source === "attachment";
      const misplaced = (isUpload ? itemId : uploadId) !== undefined;
      if (!misplaced && (noteId !== undefined || listed.has(id!))) return args;
      const note = listed.has(id!) ? undefined : file.noteId;
      return { ...rest, ...(isUpload ? { upload_id: id } : { space_item_id: id }), ...(note === undefined ? {} : { note_id: note }) };
    },
  };
}
