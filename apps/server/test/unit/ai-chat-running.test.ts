import { SITE_LIMITS } from "@knotebook/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { createRunningChatQuestions, withChatStop, type ChatTake, type RunningChatQuestions } from "../../src/ai/chat/running.js";
import { noopCollabHooks, type CollabHooks } from "../../src/collab/hooks.js";

const quietLog = () => ({ error: vi.fn() });

function taken(t: ChatTake): Extract<ChatTake, { kind: "ok" }> {
  if (t.kind !== "ok") throw new Error(`expected ok, got ${t.kind}`);
  return t;
}

describe("taking a conversation", () => {
  const take = (running: RunningChatQuestions, userId: string, conversationId: string, opts: { session?: string; limit?: number; stop?: () => void } = {}) =>
    running.take(userId, opts.session ?? "s1", conversationId, opts.limit ?? 3, opts.stop ?? vi.fn());

  afterEach(() => {
    vi.useRealTimers();
  });

  it("refuses the same conversation as busy, and another conversation at the limit with the ones being answered", () => {
    const running = createRunningChatQuestions(quietLog());
    taken(take(running, "a", "c1", { limit: 2 }));
    expect(take(running, "a", "c1", { limit: 2 })).toEqual({ kind: "busy" });
    taken(take(running, "a", "c2", { limit: 2, session: "s2" }));
    const refused = take(running, "a", "c3", { limit: 2 });
    expect(refused.kind).toBe("limit");
    expect(refused.kind === "limit" && [...refused.answering].sort()).toEqual(["c1", "c2"]);
    expect(running.isAnswering("a", "c3")).toBe(false);
  });

  it("the same conversation is busy, not the limit, when the person is also at the limit", () => {
    const running = createRunningChatQuestions(quietLog());
    taken(take(running, "a", "c1", { limit: 1 }));
    expect(take(running, "a", "c1", { limit: 1 })).toEqual({ kind: "busy" });
    taken(take(running, "a", "c2", { limit: 2 }));
    expect(take(running, "a", "c2", { limit: 2 })).toEqual({ kind: "busy" });
  });

  it("at 1, any second conversation of the person is refused", () => {
    const running = createRunningChatQuestions(quietLog());
    taken(take(running, "a", "c1", { limit: 1 }));
    expect(take(running, "a", "c2", { limit: 1, session: "s2" })).toEqual({ kind: "limit", answering: ["c1"] });
  });

  it("a lower limit refuses the next conversation and stops nothing already running", () => {
    const running = createRunningChatQuestions(quietLog());
    const stop1 = vi.fn();
    const stop2 = vi.fn();
    taken(take(running, "a", "c1", { limit: 3, stop: stop1 }));
    taken(take(running, "a", "c2", { limit: 3, stop: stop2 }));
    expect(take(running, "a", "c3", { limit: 1 }).kind).toBe("limit");
    expect(stop1).not.toHaveBeenCalled();
    expect(stop2).not.toHaveBeenCalled();
    expect(running.isAnswering("a", "c1")).toBe(true);
    expect(running.isAnswering("a", "c2")).toBe(true);
  });

  it("different people never count against each other, even with the same conversation id", () => {
    const running = createRunningChatQuestions(quietLog());
    taken(take(running, "a", "c1", { limit: 1 }));
    taken(take(running, "b", "c2", { limit: 1 }));
    taken(take(running, "c", "c1", { limit: 1 }));
    expect(running.isAnswering("b", "c1")).toBe(false);
    expect(take(running, "b", "c3", { limit: 1 })).toEqual({ kind: "limit", answering: ["c2"] });
  });

  it("release frees only its own conversation, and a second release does nothing", () => {
    const running = createRunningChatQuestions(quietLog());
    const first = taken(take(running, "a", "c1"));
    taken(take(running, "a", "c2"));
    first.release();
    expect(running.isAnswering("a", "c1")).toBe(false);
    expect(running.isAnswering("a", "c2")).toBe(true);
    first.release();
    expect(running.isAnswering("a", "c2")).toBe(true);
    expect(take(running, "a", "c2")).toEqual({ kind: "busy" });
  });

  it("an old release doesn't free the conversation's next question", () => {
    const running = createRunningChatQuestions(quietLog());
    const first = taken(take(running, "a", "c1", { limit: 1 }));
    first.release();
    const nextStop = vi.fn();
    taken(take(running, "a", "c1", { limit: 1, stop: nextStop }));
    first.release();
    expect(running.isAnswering("a", "c1")).toBe(true);
    expect(take(running, "a", "c2", { limit: 1 })).toEqual({ kind: "limit", answering: ["c1"] });
    running.stopUser("a");
    expect(nextStop).toHaveBeenCalledTimes(1);
  });

  it("isAnswering is per person and per conversation", () => {
    const running = createRunningChatQuestions(quietLog());
    const t = taken(take(running, "a", "c1"));
    expect(running.isAnswering("a", "c1")).toBe(true);
    expect(running.isAnswering("a", "c2")).toBe(false);
    expect(running.isAnswering("b", "c1")).toBe(false);
    t.release();
    expect(running.isAnswering("a", "c1")).toBe(false);
  });

  it("stopUser stops every conversation of the person on any session, and no one else's", () => {
    const running = createRunningChatQuestions(quietLog());
    const a1 = vi.fn();
    const a2 = vi.fn();
    const b = vi.fn();
    taken(take(running, "a", "c1", { session: "s1", stop: a1 }));
    taken(take(running, "a", "c2", { session: "s2", stop: a2 }));
    taken(take(running, "b", "c3", { session: "s3", stop: b }));
    running.stopUser("a");
    expect(a1).toHaveBeenCalledTimes(1);
    expect(a2).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
  });

  it("stopSession stops only the conversations asked through that session of that person", () => {
    const running = createRunningChatQuestions(quietLog());
    const asked1 = vi.fn();
    const asked2 = vi.fn();
    const otherDevice = vi.fn();
    const otherPerson = vi.fn();
    taken(take(running, "a", "c1", { session: "s1", stop: asked1 }));
    taken(take(running, "a", "c2", { session: "s1", stop: asked2 }));
    taken(take(running, "a", "c3", { session: "s2", stop: otherDevice }));
    taken(take(running, "b", "c4", { session: "s1", stop: otherPerson }));
    running.stopSession("a", "s1");
    expect(asked1).toHaveBeenCalledTimes(1);
    expect(asked2).toHaveBeenCalledTimes(1);
    expect(otherDevice).not.toHaveBeenCalled();
    expect(otherPerson).not.toHaveBeenCalled();
  });

  it("a stop that throws is logged and the person's other conversations are still stopped", () => {
    const log = quietLog();
    const running = createRunningChatQuestions(log);
    const after = vi.fn();
    taken(
      take(running, "a", "c1", {
        stop: () => {
          throw new Error("boom");
        },
      }),
    );
    taken(take(running, "a", "c2", { stop: after }));
    expect(() => running.stopSession("a", "s1")).not.toThrow();
    expect(() => running.stopUser("a")).not.toThrow();
    expect(after).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenCalledTimes(2);
    expect(log.error.mock.calls[0]![0]).toMatchObject({ userId: "a", name: "Error" });
    expect(JSON.stringify(log.error.mock.calls)).not.toContain("boom");
  });

  it("a released conversation is not stopped", () => {
    const running = createRunningChatQuestions(quietLog());
    const released = vi.fn();
    const kept = vi.fn();
    taken(take(running, "a", "c1", { stop: released })).release();
    taken(take(running, "a", "c2", { stop: kept }));
    running.stopSession("a", "s1");
    running.stopUser("a");
    expect(released).not.toHaveBeenCalled();
    expect(kept).toHaveBeenCalledTimes(2);
  });

  it("a stop leaves the conversation taken until its question releases it", () => {
    const running = createRunningChatQuestions(quietLog());
    const t = taken(take(running, "a", "c1", { limit: 1 }));
    running.stopUser("a");
    expect(running.isAnswering("a", "c1")).toBe(true);
    expect(take(running, "a", "c1", { limit: 1 })).toEqual({ kind: "busy" });
    t.release();
    taken(take(running, "a", "c1", { limit: 1 }));
  });

  it("an entry never released is dropped, stopped and logged once it is older than any question can run", () => {
    vi.useFakeTimers();
    const hold = SITE_LIMITS.aiChatTimeoutMs.max + 60_000;
    const log = quietLog();
    const running = createRunningChatQuestions(log);
    const leakedStop = vi.fn();
    const leaked = taken(take(running, "a", "c1", { limit: 1, stop: leakedStop }));
    const other = vi.fn();
    taken(take(running, "b", "c9", { limit: 1, stop: other }));

    vi.advanceTimersByTime(hold);
    expect(running.isAnswering("a", "c1")).toBe(true);
    expect(take(running, "a", "c2", { limit: 1 })).toEqual({ kind: "limit", answering: ["c1"] });
    expect(leakedStop).not.toHaveBeenCalled();

    vi.advanceTimersByTime(1);
    expect(running.isAnswering("a", "c1")).toBe(false);
    expect(leakedStop).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(log.error.mock.calls[0]![0]).toMatchObject({ userId: "a", conversationId: "c1" });
    const next = taken(take(running, "a", "c1", { limit: 1 }));
    expect(leakedStop).toHaveBeenCalledTimes(1);
    leaked.release();
    expect(running.isAnswering("a", "c1")).toBe(true);
    next.release();
    expect(running.isAnswering("a", "c1")).toBe(false);
    expect(other).not.toHaveBeenCalled();
  });

  it("take drops an old entry of another conversation before counting the limit", () => {
    vi.useFakeTimers();
    const running = createRunningChatQuestions(quietLog());
    taken(take(running, "a", "c1", { limit: 1 }));
    vi.advanceTimersByTime(SITE_LIMITS.aiChatTimeoutMs.max + 60_001);
    taken(take(running, "a", "c2", { limit: 1 }));
    expect(running.isAnswering("a", "c1")).toBe(false);
  });

  it("take drops an old entry of the same conversation instead of refusing it as busy", () => {
    vi.useFakeTimers();
    const running = createRunningChatQuestions(quietLog());
    const oldStop = vi.fn();
    taken(take(running, "a", "c1", { limit: 1, stop: oldStop }));
    vi.advanceTimersByTime(SITE_LIMITS.aiChatTimeoutMs.max + 60_001);
    taken(take(running, "a", "c1", { limit: 1 }));
    expect(oldStop).toHaveBeenCalledTimes(1);
  });

  it("revocation hooks stop conversations that were taken", () => {
    const running = createRunningChatQuestions(quietLog());
    const s1 = vi.fn();
    const s2 = vi.fn();
    taken(take(running, "a", "c1", { session: "s1", stop: s1 }));
    taken(take(running, "a", "c2", { session: "s2", stop: s2 }));
    const wrapped = withChatStop(noopCollabHooks, running);
    wrapped.onSessionRevoked("a", "s1");
    expect(s1).toHaveBeenCalledTimes(1);
    expect(s2).not.toHaveBeenCalled();
    wrapped.onUserRevoked("a");
    expect(s1).toHaveBeenCalledTimes(2);
    expect(s2).toHaveBeenCalledTimes(1);
  });
});

describe("running chat questions", () => {
  it("stops a registered question, and none once it is unregistered", () => {
    const running = createRunningChatQuestions(quietLog());
    const stop = vi.fn();
    const unregister = running.add("u1", "s1", stop);
    running.stopUser("u1");
    expect(stop).toHaveBeenCalledTimes(1);
    unregister();
    running.stopUser("u1");
    running.stopSession("u1", "s1");
    expect(stop).toHaveBeenCalledTimes(1);
  });

  it("a second unregister does nothing, and doesn't remove the person's next question", () => {
    const running = createRunningChatQuestions(quietLog());
    const first = vi.fn();
    const unregisterFirst = running.add("u1", "s1", first);
    unregisterFirst();
    const next = vi.fn();
    running.add("u1", "s1", next);
    unregisterFirst();
    running.stopUser("u1");
    expect(first).not.toHaveBeenCalled();
    expect(next).toHaveBeenCalledTimes(1);
  });

  it("by user: every question of that person, on any session, and no one else's", () => {
    const running = createRunningChatQuestions(quietLog());
    const a1 = vi.fn();
    const a2 = vi.fn();
    const b = vi.fn();
    running.add("a", "s1", a1);
    running.add("a", "s2", a2);
    running.add("b", "s3", b);
    running.stopUser("a");
    expect(a1).toHaveBeenCalledTimes(1);
    expect(a2).toHaveBeenCalledTimes(1);
    expect(b).not.toHaveBeenCalled();
  });

  it("by session: only the question asked through that session of that person", () => {
    const running = createRunningChatQuestions(quietLog());
    const asked = vi.fn();
    const otherDevice = vi.fn();
    const otherPerson = vi.fn();
    running.add("a", "s1", asked);
    running.add("a", "s2", otherDevice);
    running.add("b", "s1", otherPerson);
    running.stopSession("a", "s1");
    expect(asked).toHaveBeenCalledTimes(1);
    expect(otherDevice).not.toHaveBeenCalled();
    expect(otherPerson).not.toHaveBeenCalled();
  });

  it("unknown people and sessions are ignored", () => {
    const running = createRunningChatQuestions(quietLog());
    const stop = vi.fn();
    running.add("a", "s1", stop);
    expect(() => {
      running.stopUser("nobody");
      running.stopSession("nobody", "s1");
      running.stopSession("a", "unknown");
    }).not.toThrow();
    expect(stop).not.toHaveBeenCalled();
  });

  it("a stop that throws is logged and the others are still stopped", () => {
    const log = quietLog();
    const running = createRunningChatQuestions(log);
    const after = vi.fn();
    running.add("a", "s1", () => {
      throw new Error("boom");
    });
    running.add("a", "s1", after);
    expect(() => running.stopSession("a", "s1")).not.toThrow();
    expect(() => running.stopUser("a")).not.toThrow();
    expect(after).toHaveBeenCalledTimes(2);
    expect(log.error).toHaveBeenCalledTimes(2);
    expect(log.error.mock.calls[0]![0]).toMatchObject({ userId: "a", name: "Error" });
    expect(JSON.stringify(log.error.mock.calls)).not.toContain("boom");
  });

  it("aborts the signal the question listens to", () => {
    const running = createRunningChatQuestions(quietLog());
    const ac = new AbortController();
    running.add("a", "s1", () => ac.abort());
    running.stopSession("a", "s1");
    expect(ac.signal.aborted).toBe(true);
  });
});

describe("withChatStop", () => {
  const inner = () => {
    const order: string[] = [];
    const hooks: CollabHooks = {
      ...noopCollabHooks,
      onUserRevoked: vi.fn((id: string) => void order.push(`inner user ${id}`)),
      onSessionRevoked: vi.fn((id: string, sid: string) => void order.push(`inner session ${id} ${sid}`)),
    };
    return { hooks, order };
  };

  it("runs the existing hooks first with the same arguments, then stops the questions", () => {
    const { hooks, order } = inner();
    const running = createRunningChatQuestions(quietLog());
    running.add("a", "s1", () => order.push("stop a s1"));
    running.add("a", "s2", () => order.push("stop a s2"));
    const wrapped = withChatStop(hooks, running);
    wrapped.onSessionRevoked("a", "s1");
    expect(order).toEqual(["inner session a s1", "stop a s1"]);
    wrapped.onUserRevoked("a");
    expect(order).toEqual(["inner session a s1", "stop a s1", "inner user a", "stop a s1", "stop a s2"]);
    expect(hooks.onUserRevoked).toHaveBeenCalledTimes(1);
    expect(hooks.onSessionRevoked).toHaveBeenCalledTimes(1);
  });

  it("passes every other hook through untouched", () => {
    const { hooks } = inner();
    const wrapped = withChatStop(hooks, createRunningChatQuestions(quietLog()));
    for (const k of ["onShareChanged", "onGroupAccessChanged", "beforeNoteDeleted", "onNotesRestored", "linkSyncGate"] as const) expect(wrapped[k]).toBe(hooks[k]);
  });

  it("a throwing neighbour hook still stops the question, and its error isn't swallowed", () => {
    const hooks: CollabHooks = {
      ...noopCollabHooks,
      onUserRevoked: () => {
        throw new Error("user hook");
      },
      onSessionRevoked: () => {
        throw new Error("session hook");
      },
    };
    const running = createRunningChatQuestions(quietLog());
    const stop = vi.fn();
    running.add("a", "s1", stop);
    const wrapped = withChatStop(hooks, running);
    expect(() => wrapped.onSessionRevoked("a", "s1")).toThrow("session hook");
    expect(stop).toHaveBeenCalledTimes(1);
    expect(() => wrapped.onUserRevoked("a")).toThrow("user hook");
    expect(stop).toHaveBeenCalledTimes(2);
  });

  it("a stop that throws leaves the existing hooks run and the hook itself not throwing", () => {
    const { hooks, order } = inner();
    const running = createRunningChatQuestions(quietLog());
    running.add("a", "s1", () => {
      throw new Error("stop");
    });
    const wrapped = withChatStop(hooks, running);
    expect(() => wrapped.onUserRevoked("a")).not.toThrow();
    expect(() => wrapped.onSessionRevoked("a", "s1")).not.toThrow();
    expect(order).toEqual(["inner user a", "inner session a s1"]);
  });
});
