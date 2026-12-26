import { SITE_LIMITS } from "@knotebook/shared";
import type { CollabHooks } from "../../collab/hooks.js";
import { errorSummaryFields } from "../../lib/redact-db-error.js";

export type ChatTake = { kind: "ok"; release(): void } | { kind: "busy" } | { kind: "limit"; answering: string[] };

export interface RunningChatQuestions {
  /**
   * Checks and takes the conversation synchronously, so no other question can take it in between. `stop` must end the question as if its
   * connection closed; stopping doesn't release, so the conversation stays taken until `release`, which frees only this take and does nothing the second time.
   * Both `take` and `isAnswering` first drop, log and stop any entry of the person older than a question can run.
   */
  take(userId: string, sessionId: string, conversationId: string, limit: number, stop: () => void): ChatTake;
  isAnswering(userId: string, conversationId: string): boolean;
  /** `stop` must end the question as if its connection closed; the returned function unregisters it, and calling it again does nothing. */
  add(userId: string, sessionId: string, stop: () => void): () => void;
  stopUser(userId: string): void;
  stopSession(userId: string, sessionId: string): void;
}

type Entry = { sessionId: string; stop: () => void };
type Taken = Entry & { takenAt: number };

// A question ends by its time limit, at most aiChatTimeoutMs.max, once a tool call still running at the deadline returns; the margin covers that and storing the question before and the answer after.
// An entry older than this missed its release, and would otherwise hold its conversation and a place under the limit until a restart.
const HELD_TOO_LONG_MS = SITE_LIMITS.aiChatTimeoutMs.max + 60_000;

export function createRunningChatQuestions(log: { error(obj: object, msg: string): void }): RunningChatQuestions {
  const byUser = new Map<string, Map<string, Taken>>();
  const added = new Map<string, Set<Entry>>();
  // Runs inside a revocation hook after the DB commit, where a throw would turn the committed request into a 500.
  const stopAll = (userId: string, entries: Iterable<Entry>): void => {
    for (const e of entries) {
      try {
        e.stop();
      } catch (err) {
        log.error({ userId, ...errorSummaryFields(err) }, "AI chat question could not be stopped");
      }
    }
  };
  const takenBy = (userId: string): Map<string, Taken> | undefined => {
    const taken = byUser.get(userId);
    if (taken === undefined) return undefined;
    const now = Date.now();
    for (const [conversationId, e] of [...taken]) {
      if (now - e.takenAt <= HELD_TOO_LONG_MS) continue;
      taken.delete(conversationId);
      log.error({ userId, conversationId, heldMs: now - e.takenAt }, "AI chat question held its conversation longer than a question can run; dropped");
      stopAll(userId, [e]);
    }
    if (taken.size > 0) return taken;
    byUser.delete(userId);
    return undefined;
  };
  const entriesOf = (userId: string): Entry[] => [...(byUser.get(userId)?.values() ?? []), ...(added.get(userId) ?? [])];
  return {
    take(userId, sessionId, conversationId, limit, stop) {
      const current = takenBy(userId);
      if (current?.has(conversationId)) return { kind: "busy" };
      if (current !== undefined && current.size >= limit) return { kind: "limit", answering: [...current.keys()] };
      const entry: Taken = { sessionId, stop, takenAt: Date.now() };
      let taken = current;
      if (taken === undefined) byUser.set(userId, (taken = new Map()));
      taken.set(conversationId, entry);
      return {
        kind: "ok",
        release() {
          const held = byUser.get(userId);
          if (held === undefined || held.get(conversationId) !== entry) return;
          held.delete(conversationId);
          if (held.size === 0) byUser.delete(userId);
        },
      };
    },
    isAnswering(userId, conversationId) {
      return takenBy(userId)?.has(conversationId) ?? false;
    },
    add(userId, sessionId, stop) {
      const entry: Entry = { sessionId, stop };
      let set = added.get(userId);
      if (set === undefined) added.set(userId, (set = new Set()));
      set.add(entry);
      return () => {
        const current = added.get(userId);
        if (current === undefined || !current.delete(entry)) return;
        if (current.size === 0) added.delete(userId);
      };
    },
    stopUser(userId) {
      stopAll(userId, entriesOf(userId));
    },
    stopSession(userId, sessionId) {
      stopAll(userId, entriesOf(userId).filter(e => e.sessionId === sessionId));
    },
  };
}

/** The existing hooks run first and unchanged; the stop runs even when they throw, and their error still reaches the caller. */
export function withChatStop(hooks: CollabHooks, running: RunningChatQuestions): CollabHooks {
  return {
    ...hooks,
    onUserRevoked(userId) {
      try {
        hooks.onUserRevoked(userId);
      } finally {
        running.stopUser(userId);
      }
    },
    onSessionRevoked(userId, sessionId) {
      try {
        hooks.onSessionRevoked(userId, sessionId);
      } finally {
        running.stopSession(userId, sessionId);
      }
    },
  };
}
