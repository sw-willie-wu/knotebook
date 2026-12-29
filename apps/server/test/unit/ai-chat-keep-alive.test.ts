import { afterEach, describe, expect, it, vi } from "vitest";
import { CHAT_KEEP_ALIVE_MS, createSseKeepAlive } from "../../src/ai/chat/keep-alive.js";
import { runChatLoop } from "../../src/ai/chat/loop.js";
import { loopInput, type LoopLimits } from "./chat-loop-input.js";
import { c, startFakeUpstream } from "./chat-upstream-fake.js";

const LINE = ": keep-alive\n\n";

afterEach(() => {
  vi.useRealTimers();
});

describe("keep-alive on fake timers", () => {
  it("writes the comment line after each quiet interval", () => {
    vi.useFakeTimers();
    const out: string[] = [];
    createSseKeepAlive(s => out.push(s));
    vi.advanceTimersByTime(CHAT_KEEP_ALIVE_MS - 1);
    expect(out).toEqual([]);
    vi.advanceTimersByTime(1);
    expect(out).toEqual([LINE]);
    vi.advanceTimersByTime(CHAT_KEEP_ALIVE_MS);
    expect(out).toEqual([LINE, LINE]);
    expect(CHAT_KEEP_ALIVE_MS).toBe(15_000);
  });

  it("writes nothing while events keep going out, then once after 15 s of quiet", () => {
    vi.useFakeTimers();
    const out: string[] = [];
    const ka = createSseKeepAlive(s => out.push(s));
    for (let t = 0; t < 120_000; t += 10_000) {
      vi.advanceTimersByTime(10_000);
      ka.sent();
    }
    expect(out).toEqual([]);
    vi.advanceTimersByTime(15_000);
    expect(out).toEqual([LINE]);
  });

  it("counts from the last write: an event at 10 s moves the next line to 25 s", () => {
    vi.useFakeTimers();
    const out: number[] = [];
    const ka = createSseKeepAlive(() => out.push(Date.now()));
    const t0 = Date.now();
    vi.advanceTimersByTime(10_000);
    ka.sent();
    vi.advanceTimersByTime(30_000);
    expect(out.map(t => t - t0)).toEqual([25_000, 40_000]);
  });

  it("leaves no timer after stop(), however it is called afterwards", () => {
    vi.useFakeTimers();
    const out: string[] = [];
    const ka = createSseKeepAlive(s => out.push(s));
    vi.advanceTimersByTime(15_000);
    ka.stop();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(out).toEqual([LINE]);
    expect(() => ka.stop()).not.toThrow();
    ka.sent();
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(60_000);
    expect(out).toEqual([LINE]);
  });
});

describe("keep-alive does not let a question outlive its limits", () => {
  const limits = (o: Partial<LoopLimits>): LoopLimits => ({
    maxSteps: 4, timeoutMs: 5_000, idleMs: 300, stepTextChars: 40_000, maxToolCalls: 24, toolResultChars: 40_000, responseBytes: 16_777_216, ...o,
  });
  const run = async (upstream: { baseUrl: string }, l: LoopLimits) => {
    const out: string[] = [];
    const ka = createSseKeepAlive(s => out.push(s), 50);
    const started = Date.now();
    const result = await runChatLoop(loopInput({
      upstream: { baseUrl: upstream.baseUrl, model: "m", hasStoredKey: false },
      system: "s", history: [], user: "q", preloadedToolChars: 0, tools: [],
      executor: { has: () => false, run: async () => ({ kind: "budget_exhausted" }) },
      limits: l, signal: new AbortController().signal, chargeStep: () => true,
      emit: () => ka.sent(),
    }));
    ka.stop();
    return { result, ms: Date.now() - started, out };
  };

  it("a silent upstream still ends at the idle limit while keep-alive lines go out", async () => {
    const up = await startFakeUpstream((_b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.flushHeaders();
    });
    const { result, ms, out } = await run(up, limits({ idleMs: 300, timeoutMs: 5_000 }));
    expect(result).toMatchObject({ status: "stopped", code: "idle_timeout" });
    expect(ms).toBeLessThan(1_000);
    expect(out.length).toBeGreaterThanOrEqual(3);
    const n = out.length;
    await new Promise(r => setTimeout(r, 200));
    expect(out.length).toBe(n);
  });

  it("an upstream that keeps thinking still ends at the time limit", async () => {
    const up = await startFakeUpstream((_b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      const t = setInterval(() => res.write(`data: ${JSON.stringify(c({ reasoning_content: "." }))}\n\n`), 100);
      res.on("close", () => clearInterval(t));
    });
    const { result, ms, out } = await run(up, limits({ idleMs: 300, timeoutMs: 600 }));
    expect(result).toMatchObject({ status: "stopped", code: "time_limit" });
    expect(ms).toBeLessThan(1_500);
    const n = out.length;
    await new Promise(r => setTimeout(r, 200));
    expect(out.length).toBe(n);
  });
});
