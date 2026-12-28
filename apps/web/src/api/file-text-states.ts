import type { FileTextStateDto, NoteFileTextStatesDto, TextRetryResponseDto } from "@knotebook/shared";
import { api } from "./client";

/** The server's most ids per request. */
export const FILE_TEXT_STATES_MAX_IDS = 100;

export function retryUploadText(uploadId: string): Promise<TextRetryResponseDto> {
  return api(`/api/uploads/${encodeURIComponent(uploadId)}/text-retry`, { method: "POST" });
}

/** Without the ids: a changed key would drop the states in hand while the new ones load, or for good if that request fails. */
export const fileTextStatesKey = (noteId: string) => ["file-text-states", noteId] as const;

export interface NoteFileTextStates {
  /** An id asked for but missing from `states` has nothing to show; one not asked for is still to be asked. */
  asked: string[];
  states: Record<string, FileTextStateDto>;
}

export async function fetchNoteFileTextStates(noteId: string, ids: readonly string[], signal?: AbortSignal): Promise<NoteFileTextStates> {
  const batches: string[][] = [];
  for (let i = 0; i < ids.length; i += FILE_TEXT_STATES_MAX_IDS) batches.push(ids.slice(i, i + FILE_TEXT_STATES_MAX_IDS));
  const answers = await Promise.all(
    batches.map((batch) => api<NoteFileTextStatesDto>(`/api/notes/${encodeURIComponent(noteId)}/file-text-states?ids=${batch.join(",")}`, { signal })),
  );
  return {
    asked: [...ids],
    states: Object.fromEntries(answers.flatMap(({ files }) => files.map((file) => [file.uploadId, file.textState]))),
  };
}
