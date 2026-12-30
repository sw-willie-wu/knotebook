import { describe, expect, it, vi } from "vitest";
import { SearchGate, SearchGateError } from "../../src/notes/search-gate.js";
import { searchGateLimits } from "../../src/notes/search-groups-tuning.js";

const settle = async () => {
  for (let i = 0; i < 5; i += 1) await Promise.resolve();
};

/** Asks for a place and records what came of it. */
function ask(gate: SearchGate, userId: string, opts?: Parameters<SearchGate["acquire"]>[1]) {
  const out: { state: "waiting" | "running" | string; release: () => void } = { state: "waiting", release: () => {} };
  gate.acquire(userId, opts).then(
    release => {
      out.state = "running";
      out.release = release;
    },
    (err: SearchGateError) => (out.state = err.reason),
  );
  return out;
}

describe("SearchGate", () => {
  it("a third search of one person waits for one of their two, and is not refused", async () => {
    const gate = new SearchGate({ concurrency: 4, perUser: 2, waitMs: 1000 });
    const mine = [1, 2, 3].map(() => ask(gate, "alice"));
    await settle();
    expect(mine.map(a => a.state)).toEqual(["running", "running", "waiting"]);
    mine[0]!.release();
    await settle();
    expect(mine[2]!.state).toBe("running");
    expect([gate.running, gate.queued]).toEqual([2, 0]);
  });

  it("someone else starts at once past a person who already has all their places", async () => {
    const gate = new SearchGate({ concurrency: 3, perUser: 2, waitMs: 1000 });
    const mine = [1, 2, 3, 4].map(() => ask(gate, "alice"));
    const bob = ask(gate, "bob");
    await settle();
    expect(bob.state).toBe("running");
    const carol = ask(gate, "carol");
    await settle();
    expect(carol.state).toBe("waiting");
    bob.release();
    await settle();
    expect(carol.state).toBe("running");
    expect(mine.map(a => a.state)).toEqual(["running", "running", "waiting", "waiting"]);
  });

  it("people take turns when the site is full", async () => {
    const gate = new SearchGate({ concurrency: 1, perUser: 2, waitMs: 1000 });
    const order: string[] = [];
    const first = await gate.acquire("alice");
    const run = (who: string, name: string) => gate.acquire(who).then(release => {
      order.push(name);
      release();
    });
    const all = [run("alice", "a1"), run("alice", "a2"), run("alice", "a3"), run("bob", "b1"), run("carol", "c1")];
    first();
    await Promise.all(all);
    expect(order).toEqual(["a1", "b1", "c1", "a2", "a3"]);
    expect([gate.running, gate.queued]).toEqual([0, 0]);
  });

  it("a newer typed search drops the waiting typed ones, and leaves the others and other people alone", async () => {
    const gate = new SearchGate({ concurrency: 1, perUser: 2, waitMs: 1000 });
    const running = ask(gate, "alice", { replaceable: true });
    const typed = ask(gate, "alice", { replaceable: true });
    const other = ask(gate, "alice");
    const bob = ask(gate, "bob", { replaceable: true });
    gate.dropReplaceable("alice");
    const newer = ask(gate, "alice", { replaceable: true });
    await settle();
    expect([running, typed, other, bob, newer].map(a => a.state)).toEqual(["running", "replaced", "waiting", "waiting", "waiting"]);
  });

  it("someone who leaves while waiting gives up the turn; leaving while running changes nothing", async () => {
    const gate = new SearchGate({ concurrency: 1, perUser: 2, waitMs: 1000 });
    const [run, wait] = [new AbortController(), new AbortController()];
    const running = ask(gate, "alice", { signal: run.signal });
    const waiting = ask(gate, "bob", { signal: wait.signal });
    await settle();
    wait.abort();
    run.abort();
    await settle();
    expect([running.state, waiting.state]).toEqual(["running", "aborted"]);
    expect([gate.running, gate.queued]).toEqual([1, 0]);
    const late = ask(gate, "bob", { signal: wait.signal });
    await settle();
    expect(late.state).toBe("aborted");
  });

  it("waiting ends after waitMs; giving a place back twice frees one place", async () => {
    vi.useFakeTimers();
    try {
      const gate = new SearchGate({ concurrency: 1, perUser: 2, waitMs: 1000 });
      const running = ask(gate, "alice");
      const waiting = ask(gate, "bob");
      await vi.advanceTimersByTimeAsync(999);
      expect(waiting.state).toBe("waiting");
      await vi.advanceTimersByTimeAsync(1);
      expect(waiting.state).toBe("wait_timeout");
      running.release();
      running.release();
      const next = [ask(gate, "bob"), ask(gate, "carol")];
      await settle();
      expect(next.map(a => a.state)).toEqual(["running", "waiting"]);
    } finally {
      vi.useRealTimers();
    }
  });
});

it("two fifths of the connection pool, at least one and at most eight; one person never has them all when there are two or more", () => {
  expect([1, 2, 5, 10, 20, 100].map(n => searchGateLimits(n).concurrency)).toEqual([1, 1, 2, 4, 8, 8]);
  expect([1, 2, 5, 8, 10, 20].map(n => searchGateLimits(n).perUser)).toEqual([1, 1, 1, 2, 3, 3]);
});
