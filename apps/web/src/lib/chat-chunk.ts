import type * as ChatLazy from "@/components/chat/ChatLazy";

export type ChatChunk = typeof ChatLazy;

let loading: Promise<ChatChunk> | null = null;

/** Rejects when the chunk can't be fetched; the next call tries again. */
export function loadChatChunk(): Promise<ChatChunk> {
  if (loading !== null) return loading;
  const attempt = import("@/components/chat/ChatLazy").catch((err: unknown) => {
    if (loading === attempt) loading = null;
    throw err;
  });
  loading = attempt;
  return attempt;
}

export function prefetchChatChunk(): void {
  loadChatChunk().catch(() => undefined);
}
