import { describe, expect, it, vi } from "vitest";
import { createRunningChatQuestions, withChatStop } from "../../src/ai/chat/running.js";
import { noopCollabHooks, type CollabHooks } from "../../src/collab/hooks.js";

const quietLog = () => ({ error: vi.fn() });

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
