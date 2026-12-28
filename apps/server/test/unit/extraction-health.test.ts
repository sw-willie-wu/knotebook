import { describe, expect, it, vi } from "vitest";
import type { HealthOutcome } from "../../src/extraction/client.js";
import type { ExtractorHealth, ExtractorTool } from "../../src/extraction/contract.js";
import { abandonAfterMs, effectiveMaxBytes, sendAllowanceMs } from "../../src/extraction/effective-limit.js";
import { createHealthMonitor, type Timers } from "../../src/extraction/health.js";
import type { SiteLimits } from "../../src/site-limits/store.js";

const START = Date.UTC(2030, 0, 1);

class FakeTimers implements Timers {
  private t = 0;
  private seq = 0;
  private queue: Array<{ id: number; at: number; fn: () => void }> = [];

  setTimeout = (fn: () => void, ms: number): unknown => {
    const id = ++this.seq;
    this.queue.push({ id, at: this.t + ms, fn });
    return id;
  };

  clearTimeout = (h: unknown): void => {
    this.queue = this.queue.filter(e => e.id !== h);
  };

  now = (): Date => new Date(START + this.t);

  pendingDelays(): number[] {
    return this.queue.map(e => e.at - this.t).sort((a, b) => a - b);
  }

  async advance(ms: number): Promise<void> {
    const target = this.t + ms;
    for (;;) {
      const due = this.queue.filter(e => e.at <= target).sort((a, b) => a.at - b.at || a.id - b.id)[0];
      if (!due) break;
      this.queue = this.queue.filter(e => e !== due);
      this.t = due.at;
      due.fn();
      await flush();
    }
    this.t = target;
    await flush();
  }
}

const flush = async (): Promise<void> => {
  for (let i = 0; i < 3; i++) await new Promise<void>(r => setImmediate(r));
};

const TOOL: ExtractorTool = { name: "knotebook-extractor", release: "1.0.0", extractor_version: 1, flavor: "standard" };

function healthBody(tool: Partial<ExtractorTool> = {}, ocr = false): ExtractorHealth {
  return {
    schema_version: 1,
    spec_versions: [1],
    tool: { ...TOOL, ...tool },
    engines: { pdf: "pypdfium2", ocr: ocr ? "rapidocr" : null },
    capabilities: { formats: ["application/pdf"], ocr, render: true },
    limits: { max_body_bytes: 16_777_216, max_render_pages: 10 },
  };
}

const ok = (tool: Partial<ExtractorTool> = {}, ocr = false): HealthOutcome => ({ kind: "ok", health: healthBody(tool, ocr) });
const UNREACHABLE: HealthOutcome = { kind: "unreachable" };

function deferred(): { promise: Promise<HealthOutcome>; resolve(o: HealthOutcome): void } {
  let resolve!: (o: HealthOutcome) => void;
  const promise = new Promise<HealthOutcome>(r => {
    resolve = r;
  });
  return { promise, resolve };
}

function setup(first: HealthOutcome = ok(), serverRelease = TOOL.release) {
  const timers = new FakeTimers();
  const health = vi.fn<(signal?: AbortSignal) => Promise<HealthOutcome>>().mockResolvedValue(first);
  const log = { info: vi.fn(), warn: vi.fn(), error: vi.fn() };
  const monitor = createHealthMonitor({ health, log, serverRelease, timers });
  return { timers, health, log, monitor };
}

describe("limits in effect", () => {
  const MIB = 1_048_576;
  const site = (extractFileMaxMib: number, extractTimeoutMs = 600_000) =>
    ({ get: (key: string) => ({ extractFileMaxMib, extractTimeoutMs })[key] }) as unknown as SiteLimits;

  it.each([
    ["the extractor's when it is smaller", 128, 16 * MIB, 16 * MIB],
    ["the site's when it is smaller", 16, 128 * MIB, 16 * MIB],
    ["the site's before the extractor has answered", 128, null, 128 * MIB],
    ["at the largest site limit", 4_096, 4_096 * MIB, 4_294_967_296],
  ])("file size: %s", (_name, mib, maxBodyBytes, expected) => {
    expect(effectiveMaxBytes(site(mib), { maxBodyBytes })).toBe(expected);
  });

  it("sending is allowed 1 s for every 10 MiB", () => {
    expect([0, 1024, 10 * MIB, 25 * MIB, 4_096 * MIB].map(sendAllowanceMs)).toEqual([0, 1, 1_000, 2_500, 409_600]);
  });

  it("a claim is abandoned after the time limit, a minute, and the time to send the largest file allowed", () => {
    expect(abandonAfterMs(site(4_096), { maxBodyBytes: 4_096 * MIB })).toBe(600_000 + 60_000 + 409_600);
    expect(abandonAfterMs(site(4_096, 30_000), { maxBodyBytes: 10 * MIB })).toBe(30_000 + 60_000 + 1_000);
  });
});

describe("extractor health monitor", () => {
  it("starts with one check and then every 60 s while connected", async () => {
    const { timers, health, monitor } = setup();
    expect(monitor.snapshot()).toEqual({ status: "unreachable", checkedAt: null, tool: null, capabilities: null, maxBodyBytes: null, confirming: false });
    expect(monitor.canRun()).toBe(false);

    monitor.start();
    await flush();
    expect(health).toHaveBeenCalledTimes(1);
    expect(monitor.snapshot()).toEqual({
      status: "connected", checkedAt: new Date(START), tool: TOOL, capabilities: healthBody().capabilities, maxBodyBytes: 16_777_216, confirming: false,
    });
    expect(monitor.canRun()).toBe(true);
    expect(timers.pendingDelays()).toEqual([60_000]);

    await timers.advance(59_999);
    expect(health).toHaveBeenCalledTimes(1);
    await timers.advance(1);
    expect(health).toHaveBeenCalledTimes(2);
    expect(monitor.snapshot().checkedAt).toEqual(new Date(START + 60_000));
    expect(timers.pendingDelays()).toEqual([60_000]);
  });

  it("backs off 15, 30, 60, 120, 240, 300, 300 s while failing, and returns to 60 s after a success", async () => {
    const { timers, health, monitor } = setup(UNREACHABLE);
    monitor.start();
    await flush();

    const seen: number[] = [];
    for (let i = 0; i < 7; i++) {
      const delays = timers.pendingDelays();
      expect(delays).toHaveLength(1);
      seen.push(delays[0]! / 1000);
      await timers.advance(delays[0]!);
    }
    expect(seen).toEqual([15, 30, 60, 120, 240, 300, 300]);
    expect(health).toHaveBeenCalledTimes(8);
    expect(monitor.snapshot().status).toBe("unreachable");

    health.mockResolvedValue(ok());
    await timers.advance(timers.pendingDelays()[0]!);
    expect(monitor.snapshot().status).toBe("connected");
    expect(timers.pendingDelays()).toEqual([60_000]);

    health.mockResolvedValue(UNREACHABLE);
    await timers.advance(60_000);
    expect(timers.pendingDelays()).toEqual([15_000]);
  });

  it("unauthorized and incompatible map from the client outcome", async () => {
    const { health, monitor } = setup();
    await monitor.checkNow();
    const { capabilities, limits } = healthBody();

    for (const kind of ["unauthorized", "incompatible", "unreachable"] as const) {
      health.mockResolvedValueOnce({ kind });
      const snap = await monitor.checkNow();
      expect(snap.status).toBe(kind);
      expect(monitor.canRun()).toBe(false);
      // The last good tool, capabilities and size limit stay visible while the extractor is failing.
      expect(snap.tool).toEqual(TOOL);
      expect(snap.capabilities).toEqual(capabilities);
      expect(snap.maxBodyBytes).toBe(limits.max_body_bytes);
    }

    expect((await monitor.checkNow()).status).toBe("connected");
    expect(monitor.canRun()).toBe(true);
  });

  it("bad request stays incompatible after a successful check until the tool changes", async () => {
    const { timers, health, log, monitor } = setup();
    const connected = vi.fn();
    monitor.onConnected(connected);
    monitor.start();
    await flush();
    expect(connected).toHaveBeenCalledTimes(1);

    monitor.endRound("bad_request");
    expect(monitor.snapshot().status).toBe("incompatible");
    expect(monitor.canRun()).toBe(false);
    expect(log.error).toHaveBeenCalledTimes(1);
    expect(timers.pendingDelays()).toEqual([15_000]);

    await timers.advance(15_000);
    expect(health).toHaveBeenCalledTimes(2);
    expect(monitor.snapshot().status).toBe("incompatible");
    expect(monitor.canRun()).toBe(false);

    expect((await monitor.checkNow()).status).toBe("incompatible");

    health.mockResolvedValueOnce(UNREACHABLE);
    expect((await monitor.checkNow()).status).toBe("unreachable");
    expect((await monitor.checkNow()).status).toBe("incompatible");
    expect(connected).toHaveBeenCalledTimes(1);

    health.mockResolvedValue(ok({ release: "1.0.1" }));
    const snap = await monitor.checkNow();
    expect(snap.status).toBe("connected");
    expect(snap.tool).toEqual({ ...TOOL, release: "1.0.1" });
    expect(monitor.canRun()).toBe(true);
    expect(connected).toHaveBeenCalledTimes(2);
    expect(timers.pendingDelays()).toEqual([60_000]);
  });

  it.each([
    ["name", { name: "other-extractor" }],
    ["release", { release: "2.0.0" }],
    ["extractor_version", { extractor_version: 2 }],
    ["flavor", { flavor: "ocr" as const }],
  ])("bad request is cleared when the tool's %s changes", async (_field, change) => {
    const { health, monitor } = setup();
    await monitor.checkNow();
    monitor.endRound("bad_request");
    expect((await monitor.checkNow()).status).toBe("incompatible");
    health.mockResolvedValue(ok(change));
    expect((await monitor.checkNow()).status).toBe("connected");
  });

  it("bad request is compared with the tool cached when the request was rejected, not with later checks", async () => {
    const { health, monitor } = setup();
    await monitor.checkNow();
    monitor.endRound("bad_request");
    health.mockResolvedValue(ok({ release: "1.0.1" }));
    await monitor.checkNow();
    monitor.endRound("bad_request");
    // Rejected again by 1.0.1: going back to 1.0.1 does not clear it, but any other tool does.
    expect((await monitor.checkNow()).status).toBe("incompatible");
    health.mockResolvedValue(ok());
    expect((await monitor.checkNow()).status).toBe("connected");
  });

  it("tool_changed rechecks immediately and blocks canRun until the cache is updated, without changing status", async () => {
    const { timers, health, monitor } = setup();
    const connected = vi.fn();
    monitor.onConnected(connected);
    monitor.start();
    await flush();
    expect(connected).toHaveBeenCalledTimes(1);

    const recheck = deferred();
    health.mockImplementationOnce(() => recheck.promise);
    monitor.endRound("tool_changed");
    expect(monitor.snapshot()).toMatchObject({ status: "connected", confirming: true, tool: TOOL });
    expect(monitor.canRun()).toBe(false);
    await flush();
    expect(health).toHaveBeenCalledTimes(2);
    expect(timers.pendingDelays()).toEqual([]);

    recheck.resolve(ok({ extractor_version: 2, flavor: "ocr" }, true));
    await flush();
    expect(monitor.snapshot()).toMatchObject({
      status: "connected", confirming: false, tool: { ...TOOL, extractor_version: 2, flavor: "ocr" },
      capabilities: { ocr: true },
    });
    expect(monitor.canRun()).toBe(true);
    expect(connected).toHaveBeenCalledTimes(2);
    expect(timers.pendingDelays()).toEqual([60_000]);
  });

  it("tool_changed keeps blocking when the recheck fails, until a check succeeds", async () => {
    const { timers, health, monitor } = setup();
    monitor.start();
    await flush();
    health.mockResolvedValue(UNREACHABLE);
    monitor.endRound("tool_changed");
    await flush();
    expect(monitor.snapshot()).toMatchObject({ status: "unreachable", confirming: true });
    expect(timers.pendingDelays()).toEqual([15_000]);

    health.mockResolvedValue(ok({ extractor_version: 2 }));
    await timers.advance(15_000);
    expect(monitor.snapshot()).toMatchObject({ status: "connected", confirming: false });
    expect(monitor.canRun()).toBe(true);
  });

  it("endRound(unreachable) rechecks after 15 s", async () => {
    const { timers, health, monitor } = setup();
    monitor.start();
    await flush();
    expect(timers.pendingDelays()).toEqual([60_000]);

    monitor.endRound("unreachable");
    expect(monitor.snapshot().status).toBe("unreachable");
    expect(monitor.canRun()).toBe(false);
    expect(timers.pendingDelays()).toEqual([15_000]);

    await timers.advance(14_999);
    expect(health).toHaveBeenCalledTimes(1);
    health.mockResolvedValueOnce(UNREACHABLE);
    await timers.advance(1);
    expect(health).toHaveBeenCalledTimes(2);
    expect(timers.pendingDelays()).toEqual([30_000]);

    await timers.advance(30_000);
    expect(monitor.snapshot().status).toBe("connected");
    expect(timers.pendingDelays()).toEqual([60_000]);
  });

  it("endRound restarts the back-off at 15 s even after periodic checks have already failed", async () => {
    const { timers, health, monitor } = setup();
    monitor.start();
    await flush();
    health.mockResolvedValue(UNREACHABLE);
    await timers.advance(60_000);
    await timers.advance(15_000);
    await timers.advance(30_000);
    expect(timers.pendingDelays()).toEqual([60_000]);

    monitor.endRound("unreachable");
    expect(timers.pendingDelays()).toEqual([15_000]);
  });

  it("endRound(unauthorized) rechecks after 15 s", async () => {
    const { timers, health, monitor } = setup();
    monitor.start();
    await flush();
    monitor.endRound("unauthorized");
    expect(monitor.snapshot().status).toBe("unauthorized");
    expect(monitor.canRun()).toBe(false);
    expect(timers.pendingDelays()).toEqual([15_000]);
    await timers.advance(15_000);
    expect(health).toHaveBeenCalledTimes(2);
    expect(monitor.snapshot().status).toBe("connected");
  });

  it("a check that started before the round ended does not undo it or schedule a second check", async () => {
    const { timers, health, monitor } = setup();
    monitor.start();
    await flush();

    const late = deferred();
    let signal: AbortSignal | undefined;
    health.mockImplementationOnce(s => {
      signal = s;
      return late.promise;
    });
    const pending = monitor.checkNow();
    await flush();
    expect(signal?.aborted).toBe(false);
    monitor.endRound("unreachable");
    expect(signal?.aborted).toBe(true);
    late.resolve(ok());
    await pending;
    await flush();

    expect(monitor.snapshot().status).toBe("unreachable");
    expect(monitor.canRun()).toBe(false);
    expect(timers.pendingDelays()).toEqual([15_000]);
  });

  it("onConnected fires when canRun turns true", async () => {
    const { timers, health, monitor } = setup(UNREACHABLE);
    const connected = vi.fn();
    monitor.onConnected(connected);
    monitor.start();
    await flush();
    expect(connected).not.toHaveBeenCalled();

    health.mockResolvedValue(ok());
    await timers.advance(15_000);
    expect(connected).toHaveBeenCalledTimes(1);

    await timers.advance(60_000);
    await monitor.checkNow();
    expect(connected).toHaveBeenCalledTimes(1);

    monitor.endRound("unreachable");
    await timers.advance(15_000);
    expect(connected).toHaveBeenCalledTimes(2);
  });

  it("a throwing onConnected listener does not stop the others or the schedule", async () => {
    const { timers, log, monitor } = setup();
    const second = vi.fn();
    monitor.onConnected(() => {
      throw new Error("boom");
    });
    monitor.onConnected(second);
    monitor.start();
    await flush();
    expect(second).toHaveBeenCalledTimes(1);
    expect(log.error).toHaveBeenCalled();
    expect(timers.pendingDelays()).toEqual([60_000]);
  });

  it("a health function that throws synchronously counts as a failed check and the monitor recovers", async () => {
    const { timers, health, monitor } = setup();
    health.mockImplementationOnce(() => {
      throw new Error("boom");
    });
    monitor.start();
    await flush();
    expect(monitor.snapshot().status).toBe("unreachable");
    expect(timers.pendingDelays()).toEqual([15_000]);

    await timers.advance(15_000);
    expect(health).toHaveBeenCalledTimes(2);
    expect(monitor.snapshot().status).toBe("connected");
    expect(timers.pendingDelays()).toEqual([60_000]);
  });

  it("a throwing logger neither stops the schedule nor escapes as an error", async () => {
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => unhandled.push(reason);
    process.on("unhandledRejection", onUnhandled);
    try {
      const timers = new FakeTimers();
      const health = vi.fn<(signal?: AbortSignal) => Promise<HealthOutcome>>().mockResolvedValue(ok({ release: "9.9.9" }));
      const boom = () => {
        throw new Error("logger down");
      };
      const log = { info: vi.fn(boom), warn: vi.fn(boom), error: vi.fn(boom) };
      const monitor = createHealthMonitor({ health, log, serverRelease: "1.0.0", timers });

      monitor.start();
      await flush();
      expect(log.info).toHaveBeenCalled();
      expect(log.warn).toHaveBeenCalled();
      expect(monitor.snapshot().status).toBe("connected");
      expect(timers.pendingDelays()).toEqual([60_000]);

      expect(() => monitor.endRound("bad_request")).not.toThrow();
      expect(log.error).toHaveBeenCalled();
      expect(monitor.snapshot().status).toBe("incompatible");
      expect(timers.pendingDelays()).toEqual([15_000]);

      health.mockResolvedValue(UNREACHABLE);
      await timers.advance(15_000);
      expect(monitor.snapshot().status).toBe("unreachable");
      expect(timers.pendingDelays()).toEqual([30_000]);
      await flush();
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("release mismatch only warns", async () => {
    const { log, monitor } = setup(ok({ release: "9.9.9" }), "1.0.0");
    const snap = await monitor.checkNow();
    expect(snap.status).toBe("connected");
    expect(monitor.canRun()).toBe(true);
    const mismatchWarns = () => log.warn.mock.calls.filter(c => JSON.stringify(c).includes("9.9.9"));
    expect(mismatchWarns()).toHaveLength(1);
    await monitor.checkNow();
    expect(mismatchWarns()).toHaveLength(1);

    const { health: h2, log: log2, monitor: m2 } = setup(ok({ release: "9.9.9" }), "1.0.0");
    await m2.checkNow();
    h2.mockResolvedValueOnce(ok({ release: "1.0.0" }));
    await m2.checkNow();
    await m2.checkNow();
    expect(log2.warn.mock.calls.filter(c => JSON.stringify(c).includes("9.9.9"))).toHaveLength(2);

    const same = setup(ok(), TOOL.release);
    await same.monitor.checkNow();
    expect(same.log.warn).not.toHaveBeenCalled();
  });

  it("stop cancels the pending check", async () => {
    const { timers, health, monitor } = setup();
    monitor.start();
    await flush();
    expect(timers.pendingDelays()).toEqual([60_000]);

    monitor.stop();
    expect(timers.pendingDelays()).toEqual([]);
    await timers.advance(3_600_000);
    expect(health).toHaveBeenCalledTimes(1);

    monitor.endRound("unreachable");
    expect(timers.pendingDelays()).toEqual([]);
    await monitor.checkNow();
    monitor.start();
    await flush();
    expect(health).toHaveBeenCalledTimes(1);
  });

  it("stop aborts a check in flight and ignores its result", async () => {
    const { timers, health, monitor } = setup(UNREACHABLE);
    const inFlight = deferred();
    let signal: AbortSignal | undefined;
    health.mockImplementationOnce(s => {
      signal = s;
      return inFlight.promise;
    });
    monitor.start();
    await flush();

    monitor.stop();
    expect(signal?.aborted).toBe(true);
    inFlight.resolve(ok());
    await flush();
    expect(monitor.snapshot().status).toBe("unreachable");
    expect(timers.pendingDelays()).toEqual([]);
  });

  it("the size limit follows the last good answer", async () => {
    const { health, monitor } = setup();
    expect((await monitor.checkNow()).maxBodyBytes).toBe(16_777_216);
    health.mockResolvedValue({ kind: "ok", health: { ...healthBody(), limits: { max_body_bytes: 4_294_967_296, max_render_pages: 10 } } });
    expect((await monitor.checkNow()).maxBodyBytes).toBe(4_294_967_296);
  });

  it("checkNow replaces the scheduled check, and concurrent calls share one request", async () => {
    const { timers, health, monitor } = setup();
    monitor.start();
    await flush();
    await timers.advance(30_000);

    const slow = deferred();
    health.mockImplementationOnce(() => slow.promise);
    const a = monitor.checkNow();
    const b = monitor.checkNow();
    await timers.advance(30_000);
    expect(health).toHaveBeenCalledTimes(2);
    slow.resolve(ok());
    await Promise.all([a, b]);
    expect(timers.pendingDelays()).toEqual([60_000]);
  });

  it("without start, checks and round ends change state but schedule nothing", async () => {
    const { timers, health, monitor } = setup();
    expect((await monitor.checkNow()).status).toBe("connected");
    monitor.endRound("unreachable");
    monitor.endRound("tool_changed");
    await flush();
    expect(health).toHaveBeenCalledTimes(1);
    expect(timers.pendingDelays()).toEqual([]);
    expect(monitor.snapshot()).toMatchObject({ status: "unreachable", confirming: true });
    expect((await monitor.checkNow())).toMatchObject({ status: "connected", confirming: false });
  });
});
