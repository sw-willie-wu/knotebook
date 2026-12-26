import { describe, expect, it, vi } from "vitest";
import { ExportQueue, ExportQueueError, type ExportQueueLimits, type ExportTicket } from "../../src/transfer/export-queue.js";

function setup(over: Partial<ExportQueueLimits> = {}) {
  const limits: ExportQueueLimits = { concurrency: 1, perUser: 1, queueMax: 10, waitMs: 60_000, ...over };
  return { limits, queue: new ExportQueue(() => limits) };
}

const reasonOf = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (err) {
    if (err instanceof ExportQueueError) return err.reason;
    throw err;
  }
  return null;
};

describe("ExportQueue", () => {
  it("grants at once while below concurrency; the next one waits and starts when the first releases", async () => {
    const { queue } = setup();
    const a = await queue.acquire("a");
    let bGranted = false;
    const pb = queue.acquire("b").then(r => {
      bGranted = true;
      return r;
    });
    await Promise.resolve();
    expect(bGranted).toBe(false);
    expect(queue.running).toBe(1);
    expect(queue.queued).toBe(1);
    a.release();
    const b = await pb;
    expect(queue.running).toBe(1);
    expect(queue.queued).toBe(0);
    b.release();
    expect(queue.running).toBe(0);
  });

  it("release is one-shot: a second call does not free someone else's slot", async () => {
    const { queue } = setup();
    const a = await queue.acquire("a");
    const pb = queue.acquire("b");
    a.release();
    const b = await pb;
    a.release();
    expect(queue.running).toBe(1);
    b.release();
    expect(queue.running).toBe(0);
  });

  it("endPacking frees the packing slot for the next person but keeps the person's own count until release", async () => {
    const { queue } = setup({ concurrency: 1 });
    const a = await queue.acquire("a");
    const pb = queue.acquire("b");
    a.endPacking();
    const b = await pb;
    expect(queue.running).toBe(1);
    // a's file is still being sent: a cannot start another download, b can't be hurt by it either.
    expect(await reasonOf(queue.acquire("a"))).toBe("user_busy");
    a.endPacking();
    expect(queue.running).toBe(1);
    a.release();
    a.release();
    expect(queue.running).toBe(1);
    const pa = queue.acquire("a");
    b.release();
    (await pa).release();
    expect(queue.running).toBe(0);
  });

  it("one per person across queued + running", async () => {
    const { queue } = setup({ concurrency: 2 });
    const a = await queue.acquire("a");
    expect(await reasonOf(queue.acquire("a"))).toBe("user_busy");
    a.release();
    // Free again once the first is released.
    (await queue.acquire("a")).release();
  });

  it("per-user cap also counts a queued entry", async () => {
    const { queue } = setup({ concurrency: 1 });
    const a = await queue.acquire("a");
    const pb = queue.acquire("b");
    expect(await reasonOf(queue.acquire("b"))).toBe("user_busy");
    a.release();
    (await pb).release();
  });

  it("round-robin by user, not first come first served", async () => {
    const { queue } = setup({ concurrency: 1, perUser: 5 });
    const hold = await queue.acquire("z");
    const order: string[] = [];
    const releases: ExportTicket[] = [];
    const track = (u: string) =>
      void queue.acquire(u).then(r => {
        order.push(u);
        releases.push(r);
      });
    // a1 a2 a3 queue first, b1 and c1 arrive later.
    for (const u of ["a", "a", "a", "b", "c"]) track(u);
    hold.release();
    for (let i = 0; i < 5; i++) {
      await vi.waitFor(() => expect(order).toHaveLength(i + 1));
      releases[i]!.release();
    }
    expect(order.slice(0, 3)).toEqual(["a", "b", "c"]);
    expect(order.slice(3)).toEqual(["a", "a"]);
  });

  it("queue full rejects without counting as a download", async () => {
    const { queue } = setup({ concurrency: 1, queueMax: 1 });
    const a = await queue.acquire("a");
    const pb = queue.acquire("b");
    expect(await reasonOf(queue.acquire("c"))).toBe("queue_full");
    expect(queue.queued).toBe(1);
    a.release();
    (await pb).release();
  });

  it("waiting too long rejects and leaves the queue", async () => {
    vi.useFakeTimers();
    try {
      const { queue } = setup({ waitMs: 5_000 });
      const a = await queue.acquire("a");
      const pb = reasonOf(queue.acquire("b"));
      await vi.advanceTimersByTimeAsync(5_000);
      expect(await pb).toBe("wait_timeout");
      expect(queue.queued).toBe(0);
      // b's per-user count was returned too.
      a.release();
      (await queue.acquire("b")).release();
    } finally {
      vi.useRealTimers();
    }
  });

  it("an aborted waiter leaves the queue and is never granted", async () => {
    const { queue } = setup();
    const a = await queue.acquire("a");
    const ac = new AbortController();
    const pb = reasonOf(queue.acquire("b", ac.signal));
    const pc = queue.acquire("c");
    ac.abort();
    expect(await pb).toBe("aborted");
    expect(queue.queued).toBe(1);
    a.release();
    (await pc).release();
    expect(queue.running).toBe(0);
  });

  it("an already aborted signal rejects at once", async () => {
    const { queue } = setup();
    const ac = new AbortController();
    ac.abort();
    expect(await reasonOf(queue.acquire("a", ac.signal))).toBe("aborted");
    expect(queue.running).toBe(0);
  });

  it("limits are read live: raising concurrency + kick() starts waiters, lowering takes effect on the next acquire", async () => {
    const { queue, limits } = setup({ concurrency: 1, perUser: 3 });
    const a = await queue.acquire("a");
    let granted = 0;
    const pb = queue.acquire("b").then(r => (granted++, r));
    await Promise.resolve();
    expect(granted).toBe(0);
    limits.concurrency = 2;
    queue.kick();
    const b = await pb;
    expect(queue.running).toBe(2);
    limits.concurrency = 1;
    const pc = queue.acquire("c");
    a.release();
    await Promise.resolve();
    expect(queue.running).toBe(1); // b still runs; c waits because concurrency is 1 again
    b.release();
    (await pc).release();
  });
});
