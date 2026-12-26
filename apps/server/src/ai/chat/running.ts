import type { CollabHooks } from "../../collab/hooks.js";
import { errorSummaryFields } from "../../lib/redact-db-error.js";

export interface RunningChatQuestions {
  /** `stop` must end the question as if its connection closed; the returned function unregisters it, and calling it again does nothing. */
  add(userId: string, sessionId: string, stop: () => void): () => void;
  stopUser(userId: string): void;
  stopSession(userId: string, sessionId: string): void;
}

type Entry = { sessionId: string; stop: () => void };

export function createRunningChatQuestions(log: { error(obj: object, msg: string): void }): RunningChatQuestions {
  const byUser = new Map<string, Set<Entry>>();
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
  return {
    add(userId, sessionId, stop) {
      const entry: Entry = { sessionId, stop };
      let set = byUser.get(userId);
      if (set === undefined) byUser.set(userId, (set = new Set()));
      set.add(entry);
      return () => {
        const current = byUser.get(userId);
        if (current === undefined || !current.delete(entry)) return;
        if (current.size === 0) byUser.delete(userId);
      };
    },
    stopUser(userId) {
      const set = byUser.get(userId);
      if (set !== undefined) stopAll(userId, [...set]);
    },
    stopSession(userId, sessionId) {
      const set = byUser.get(userId);
      if (set !== undefined) stopAll(userId, [...set].filter(e => e.sessionId === sessionId));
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
