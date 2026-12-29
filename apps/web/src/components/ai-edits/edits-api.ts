import { useEffect, useRef } from "react";
import { useMutation, useQuery, useQueryClient, type QueryClient, type UseQueryResult } from "@tanstack/react-query";
import { AI_SSE_EVENTS, CHAT_EDIT_KINDS, type EditActionResult, type EditSuggestionDto } from "@knotebook/shared";
import { chatKeys, useChatQueryRetry } from "@/api/ai-chat-status";
import { api, ApiFail, apiFailFromBody } from "@/api/client";
import { NOTE_EDITS_QUERY_KEY } from "@/api/noteEdits";
import { readSseFrames } from "@/api/sse-frame";
import { useChatHolder } from "@/lib/chat-holder";

const BASE = "/api/ai/edit-suggestions";
/** The most ids the server takes in one request. */
const MAX_IDS = 40;

/** The user id comes last, so `note(noteId)` still covers the list and another account never reads it. */
export const editKeys = {
  all: ["edit-suggestions"] as const,
  note: (noteId: string) => ["edit-suggestions", noteId] as const,
  list: (noteId: string, userId: string) => ["edit-suggestions", noteId, userId] as const,
};

const isKind = (v: unknown) => (CHAT_EDIT_KINDS as readonly unknown[]).includes(v);

function isSuggestion(v: unknown): v is EditSuggestionDto {
  if (typeof v !== "object" || v === null) return false;
  const s = v as Partial<Record<keyof EditSuggestionDto, unknown>>;
  return typeof s.id === "string" && isKind(s.kind) && Array.isArray(s.baseIds) && Array.isArray(s.blocks) && typeof s.stale === "boolean";
}

/** The person's undecided suggestions for the note, in document order. */
export function fetchEditSuggestions(noteId: string, signal?: AbortSignal): Promise<EditSuggestionDto[]> {
  return api<{ suggestions: unknown[] }>(`/api/notes/${encodeURIComponent(noteId)}/edit-suggestions`, { signal }).then((body) =>
    body.suggestions.filter(isSuggestion),
  );
}

export function useEditSuggestions(noteId: string, enabled: boolean): UseQueryResult<EditSuggestionDto[], ApiFail> {
  const { userId } = useChatHolder();
  const retry = useChatQueryRetry();
  return useQuery<EditSuggestionDto[], ApiFail>({
    queryKey: editKeys.list(noteId, userId ?? ""),
    queryFn: ({ signal }) => fetchEditSuggestions(noteId, signal),
    enabled: enabled && userId !== null,
    retry,
  });
}

/**
 * Rereads what applying, dropping, undoing or regenerating a suggestion changes. Resolves once the suggestion lists on screen
 * have been read again.
 */
export function rereadEdits(queryClient: QueryClient, userId: string): Promise<void> {
  // Every conversation of the person: a note doesn't know which one its suggestions came from.
  void queryClient.invalidateQueries({ queryKey: chatKeys.conversation(userId, "").slice(0, -1) });
  void queryClient.invalidateQueries({ queryKey: NOTE_EDITS_QUERY_KEY("").slice(0, -1) });
  return queryClient.invalidateQueries({ queryKey: editKeys.all });
}

/** Whether the request failed without an answer: `fetch`, and reading a stream it opened, then reject with a TypeError. */
export const isUnreachable = (err: unknown): boolean => err instanceof TypeError;

export type EditAction = "apply" | "drop" | "revert";

/**
 * Once a batch has gone through, a later refusal no longer rejects: the places without an outcome come back as `failed`.
 * `onBatch` gets the outcomes of a batch while places are left; false sends no more.
 */
async function postEditAction(action: EditAction, ids: string[], onBatch: (batch: EditActionResult[]) => boolean): Promise<EditActionResult[]> {
  const results: EditActionResult[] = [];
  let left = ids;
  while (left.length > 0) {
    let batch: EditActionResult[];
    try {
      batch = (await api<{ results: EditActionResult[] }>(`${BASE}/${action}`, { method: "POST", body: JSON.stringify({ ids: left.slice(0, MAX_IDS) }) })).results;
    } catch (err) {
      if (results.length === 0) throw err;
      break;
    }
    results.push(...batch);
    // The server starts no further place once a request has taken long, and leaves those out of its answer.
    const answered = new Set(batch.map((r) => r.id));
    const before = left.length;
    left = left.filter((id) => !answered.has(id));
    if (left.length === before || (left.length > 0 && !onBatch(batch))) break;
  }
  return [...results, ...left.map((id): EditActionResult => ({ id, ok: false, code: "failed" }))];
}

/** One instance tracks one request: use one per control that shows its own pending state. */
export function useEditAction() {
  const userId = useChatHolder().userId ?? "";
  const queryClient = useQueryClient();
  const mounted = useRef(false);
  useEffect(() => {
    mounted.current = true;
    return () => void (mounted.current = false);
  }, []);
  /** `onReread` gets the ids that have an outcome once the lists have been read again with it; not for the last batch. */
  return useMutation<EditActionResult[], ApiFail, { action: EditAction; ids: string[]; onReread?: (ids: string[]) => void }>({
    // Paused while offline, it would be sent on reconnecting, ahead of what the person has typed since.
    networkMode: "always",
    mutationFn: ({ action, ids, onReread }) =>
      postEditAction(action, ids, (batch) => {
        if (action === "drop") return true;
        if (mounted.current) void rereadEdits(queryClient, userId).then(() => onReread?.(batch.map((r) => r.id)));
        return mounted.current;
      }),
    // Returned, so the controls stay disabled until the list no longer shows what was decided.
    onSettled: () => rereadEdits(queryClient, userId),
  });
}

/**
 * Resolves with the suggestion as it is now. Rejects with ApiFail (status 200 once the stream has started), with the signal's
 * error on abort, or with fetch's own error when the connection fails. The caller calls `rereadEdits` afterwards.
 * Not `api()`: a 2xx response is an event stream.
 */
export async function streamRegenerate(id: string, handlers: { onDelta(text: string): void }, signal: AbortSignal): Promise<EditSuggestionDto> {
  const response = await fetch(`${BASE}/${encodeURIComponent(id)}/regenerate`, { method: "POST", credentials: "include", signal });
  if (!response.ok) {
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      body = undefined;
    }
    throw apiFailFromBody(response.status, body);
  }
  const reader = response.body?.getReader();
  let result: EditSuggestionDto | undefined;
  if (reader) {
    try {
      await readSseFrames(reader, (frame) => {
        const data = (typeof frame.data === "object" && frame.data !== null ? frame.data : {}) as Record<string, unknown>;
        if (frame.event === AI_SSE_EVENTS.delta && typeof data.text === "string") handlers.onDelta(data.text);
        if (frame.event === AI_SSE_EVENTS.error) {
          throw new ApiFail(200, typeof data.code === "string" ? data.code : "internal", typeof data.message === "string" ? data.message : "AI stream error");
        }
        if (frame.event !== AI_SSE_EVENTS.done) return false;
        if (isSuggestion(data.suggestion)) result = data.suggestion;
        return true;
      });
    } catch (err) {
      // Left open, the server keeps generating for nobody.
      void reader.cancel().catch(() => undefined);
      throw err;
    }
  }
  // Unlike a selection action, a stream that just ends saved nothing this page can show.
  if (result === undefined) throw new ApiFail(200, "internal", "The stream ended without a suggestion.");
  return result;
}
