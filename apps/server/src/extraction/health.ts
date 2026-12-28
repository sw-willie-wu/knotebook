import type { FastifyBaseLogger } from "fastify";
import type { ExtractorClient, HealthOutcome } from "./client.js";
import type { ExtractorHealth, ExtractorTool } from "./contract.js";

export type ExtractorStatus = "not_configured" | "connected" | "unreachable" | "unauthorized" | "incompatible";

export interface HealthSnapshot {
  status: ExtractorStatus;
  checkedAt: Date | null;
  tool: ExtractorTool | null;
  capabilities: ExtractorHealth["capabilities"] | null;
  maxBodyBytes: number | null;
  confirming: boolean;
}

export type RoundEnd = "unreachable" | "unauthorized" | "bad_request" | "tool_changed";

export interface HealthMonitor {
  snapshot(): HealthSnapshot;
  canRun(): boolean;
  start(): void;
  stop(): void;
  checkNow(): Promise<HealthSnapshot>;
  endRound(reason: RoundEnd): void;
  /** Called each time canRun() turns from false to true. */
  onConnected(listener: () => void): void;
}

export interface Timers {
  setTimeout(fn: () => void, ms: number): unknown;
  clearTimeout(h: unknown): void;
  now(): Date;
}

const HEALTH_INTERVAL_MS = 60_000;
const HEALTH_RETRY_FIRST_MS = 15_000;
const HEALTH_RETRY_MAX_MS = 300_000;

const realTimers: Timers = {
  setTimeout(fn, ms) {
    const h = setTimeout(fn, ms);
    h.unref();
    return h;
  },
  clearTimeout(h) {
    clearTimeout(h as ReturnType<typeof setTimeout>);
  },
  now: () => new Date(),
};

function sameTool(a: ExtractorTool, b: ExtractorTool): boolean {
  return a.name === b.name && a.release === b.release && a.extractor_version === b.extractor_version && a.flavor === b.flavor;
}

/**
 * Checks are scheduled only between start() and stop(); before start() the monitor changes state only through
 * checkNow() and endRound().
 */
export function createHealthMonitor(deps: {
  health: ExtractorClient["health"];
  log: Pick<FastifyBaseLogger, "info" | "warn" | "error">;
  serverRelease: string;
  timers?: Timers;
}): HealthMonitor {
  const timers = deps.timers ?? realTimers;

  let status: ExtractorStatus = "unreachable";
  let checkedAt: Date | null = null;
  let tool: ExtractorTool | null = null;
  let capabilities: ExtractorHealth["capabilities"] | null = null;
  let maxBodyBytes: number | null = null;
  let confirming = false;
  // A 400 carries no tool, so the only sign the extractor was fixed is a tool different from the one cached when it rejected us.
  let rejectedBy: { tool: ExtractorTool | null } | null = null;
  let failures = 0;
  let warnedRelease: string | null = null;
  let loggedStatus: ExtractorStatus | null = null;

  let started = false;
  let stopped = false;
  let timer: unknown = null;
  // Bumped by endRound() and stop(): a check that was already on the wire must not overwrite what the round just learned.
  let epoch = 0;
  let inflight: { epoch: number; abort: AbortController; promise: Promise<HealthSnapshot> } | null = null;
  const listeners: Array<() => void> = [];

  const canRun = (): boolean => status === "connected" && !confirming;

  const snapshot = (): HealthSnapshot => ({ status, checkedAt, tool, capabilities, maxBodyBytes, confirming });

  // A logger that throws must not cost the next check: every log call here runs before a timer is armed.
  function log(level: "info" | "warn" | "error", fields: object, msg: string): void {
    try {
      deps.log[level](fields, msg);
    } catch {
      /* nowhere to report it */
    }
  }

  function setStatus(next: ExtractorStatus): void {
    status = next;
    if (next === loggedStatus) return;
    loggedStatus = next;
    if (next === "connected") log("info", { tool }, "extractor connected");
    else log("warn", { status: next }, "extractor not available");
  }

  function notifyIfNowRunnable(couldRunBefore: boolean): void {
    if (couldRunBefore || !canRun()) return;
    for (const listener of listeners) {
      try {
        listener();
      } catch (err) {
        log("error", { err }, "extractor onConnected listener failed");
      }
    }
  }

  function clearTimer(): void {
    if (timer === null) return;
    timers.clearTimeout(timer);
    timer = null;
  }

  function arm(ms: number): void {
    clearTimer();
    if (!started || stopped) return;
    timer = timers.setTimeout(() => {
      timer = null;
      void check();
    }, ms);
  }

  function retryDelay(): number {
    return Math.min(HEALTH_RETRY_FIRST_MS * 2 ** Math.max(failures - 1, 0), HEALTH_RETRY_MAX_MS);
  }

  function apply(outcome: HealthOutcome): void {
    const couldRunBefore = canRun();
    checkedAt = timers.now();
    if (outcome.kind === "ok") {
      const reported = outcome.health.tool;
      tool = reported;
      capabilities = outcome.health.capabilities;
      maxBodyBytes = outcome.health.limits.max_body_bytes;
      confirming = false;
      if (rejectedBy && (rejectedBy.tool === null || !sameTool(rejectedBy.tool, reported))) rejectedBy = null;
      if (rejectedBy) {
        failures++;
        setStatus("incompatible");
      } else {
        failures = 0;
        setStatus("connected");
      }
      if (reported.release !== deps.serverRelease) {
        if (warnedRelease !== reported.release) {
          warnedRelease = reported.release;
          log("warn", { extractorRelease: reported.release, serverRelease: deps.serverRelease }, "extractor release differs from the server release");
        }
      } else {
        warnedRelease = null;
      }
    } else {
      failures++;
      setStatus(outcome.kind);
    }
    notifyIfNowRunnable(couldRunBefore);
  }

  function check(): Promise<HealthSnapshot> {
    if (stopped) return Promise.resolve(snapshot());
    if (inflight && inflight.epoch === epoch) return inflight.promise;
    const abort = new AbortController();
    const entry = { epoch, abort, promise: Promise.resolve(snapshot()) };
    // Set before calling health(): a synchronous throw runs the whole body below without yielding, and must find itself in `inflight` to clear it.
    inflight = entry;
    entry.promise = (async () => {
      let outcome: HealthOutcome;
      try {
        outcome = await deps.health(abort.signal);
      } catch {
        outcome = { kind: "unreachable" };
      }
      if (inflight === entry) inflight = null;
      if (stopped || entry.epoch !== epoch) return snapshot();
      apply(outcome);
      arm(status === "connected" ? HEALTH_INTERVAL_MS : retryDelay());
      return snapshot();
    })();
    return entry.promise;
  }

  function dropInflight(): void {
    epoch++;
    inflight?.abort.abort();
    inflight = null;
  }

  return {
    snapshot,
    canRun,
    start() {
      if (started || stopped) return;
      started = true;
      void check();
    },
    stop() {
      stopped = true;
      clearTimer();
      dropInflight();
    },
    checkNow: check,
    endRound(reason) {
      dropInflight();
      clearTimer();
      if (reason === "tool_changed") {
        confirming = true;
        if (started) void check();
        return;
      }
      if (reason === "bad_request") {
        rejectedBy = { tool };
        log("error", { tool }, "extractor rejected a request as malformed; extraction stays off until the extractor changes");
        setStatus("incompatible");
      } else {
        setStatus(reason);
      }
      failures = 1;
      arm(retryDelay());
    },
    onConnected(listener) {
      listeners.push(listener);
    },
  };
}
