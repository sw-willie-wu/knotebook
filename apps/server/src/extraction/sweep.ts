import type { FastifyBaseLogger } from "fastify";
import type { AppConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { errorSummary } from "../notes/link-conversion.js";
import type { SiteLimits } from "../site-limits/store.js";
import { createExtractorClient, type ExtractorClient } from "./client.js";
import { createHealthMonitor, type HealthMonitor, type HealthSnapshot, type RoundEnd, type Timers } from "./health.js";
import { processClaim, versionOf, type ProcessOutcome } from "./process-one.js";
import { readOcrMode } from "./settings.js";
import { claimLogFields, claimNextInTx, type Claim } from "./tx/claim.js";
import { writeExtractionResultInTx, type ExtractionTxHooks, type ResultInput } from "./tx/write-result.js";

export interface RoundSummary { processed: number; endedBy: RoundEnd | "empty" | "not_ready" | "aborted" | "already_running" | "error" }

export interface ExtractionService {
  readonly configured: boolean;
  status(): HealthSnapshot;
  /** Debounced; does nothing when not configured or stopped. Never throws. */
  kick(): void;
  start(): void;
  /** Aborts the round in progress and its request, and releases the claim when the database allows. Final. */
  stop(): Promise<void>;
  /** Never rejects. */
  runRound(): Promise<RoundSummary>;
  /** Resolves once the round in progress, if any, has finished. */
  idle(): Promise<void>;
  health(): HealthMonitor | null;
}

export interface ExtractionServiceDeps {
  db: Db;
  siteLimits: SiteLimits;
  uploadsDir: string;
  log: FastifyBaseLogger;
  extractor: AppConfig["extractor"];
  serverRelease: string;
  client?: ExtractorClient;
  timers?: Timers;
  txHooks?: ExtractionTxHooks;
  intervalMs?: number;
  kickDebounceMs?: number;
}

export const EXTRACTION_ROUND_INTERVAL_MS = 30_000;
export const EXTRACTION_KICK_DEBOUNCE_MS = 2_000;
// A claim older than the request deadline plus this is taken to belong to a process that died.
export const EXTRACTION_ABANDON_GRACE_MS = 60_000;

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

function notConfigured(): ExtractionService {
  return {
    configured: false,
    status: () => ({ status: "not_configured", checkedAt: null, tool: null, capabilities: null, confirming: false }),
    kick() {},
    start() {},
    stop: async () => {},
    runRound: async () => ({ processed: 0, endedBy: "not_ready" }),
    idle: async () => {},
    health: () => null,
  };
}

interface RoundResult { summary: RoundSummary; endRound: RoundEnd | null }

/**
 * One file at a time: a round claims, sends and settles one file before claiming the next, and only one round runs.
 * Timers, listeners and kick() only ever start a round; a round never rejects, because nothing here may produce an unhandled rejection.
 */
export function createExtractionService(deps: ExtractionServiceDeps): ExtractionService {
  if (deps.extractor === null) return notConfigured();
  const timers = deps.timers ?? realTimers;
  const client = deps.client ?? createExtractorClient(deps.extractor);
  const health = createHealthMonitor({ health: signal => client.health(signal), log: deps.log, serverRelease: deps.serverRelease, timers });
  const intervalMs = deps.intervalMs ?? EXTRACTION_ROUND_INTERVAL_MS;
  const kickDebounceMs = deps.kickDebounceMs ?? EXTRACTION_KICK_DEBOUNCE_MS;

  const abort = new AbortController();
  let started = false;
  let stopped = false;
  let current: Promise<RoundSummary> | null = null;
  let roundTimer: unknown = null;
  let kickTimer: unknown = null;
  let rerunRequested = false;

  function log(level: "info" | "warn" | "error", fields: object, msg: string): void {
    try {
      deps.log[level](fields, msg);
    } catch {
      /* nowhere to report it */
    }
  }

  function clearRoundTimer(): void {
    if (roundTimer === null) return;
    timers.clearTimeout(roundTimer);
    roundTimer = null;
  }

  /** The schedule restarts after every round, so rounds never overlap the next tick. */
  function armRoundTimer(): void {
    clearRoundTimer();
    if (!started || stopped) return;
    roundTimer = timers.setTimeout(() => {
      roundTimer = null;
      void runRound();
    }, intervalMs);
  }

  async function writeQuietly(input: ResultInput): Promise<void> {
    try {
      await deps.db.transaction(tx => writeExtractionResultInTx(tx, input, deps.txHooks));
    } catch {
      /* the claim is re-picked once it counts as abandoned */
    }
  }

  function scheduleKick(): void {
    if (stopped || kickTimer !== null) return;
    kickTimer = timers.setTimeout(() => {
      kickTimer = null;
      void runRound();
    }, kickDebounceMs);
  }

  async function executeRound(): Promise<RoundResult> {
    let processed = 0;
    const end = (endedBy: RoundSummary["endedBy"], endRound: RoundEnd | null = null): RoundResult => ({ summary: { processed, endedBy }, endRound });
    for (;;) {
      if (abort.signal.aborted) return end("aborted");
      const snapshot = health.snapshot();
      if (!health.canRun() || snapshot.tool === null || snapshot.capabilities === null) return end("not_ready");

      let claim: Claim | null;
      try {
        const abandonAfterMs = deps.siteLimits.get("extractTimeoutMs") + EXTRACTION_ABANDON_GRACE_MS;
        const params = { formats: snapshot.capabilities.formats, extractorVersion: snapshot.tool.extractor_version, abandonAfterMs };
        claim = await deps.db.transaction(tx => claimNextInTx(tx, params, deps.txHooks));
      } catch (err) {
        log("error", { err: errorSummary(err) }, "extraction: claiming the next file failed");
        return end("error");
      }
      if (claim === null) return end("empty");

      const startedAt = performance.now();
      let outcome: ProcessOutcome;
      try {
        const ocrMode = await readOcrMode(deps.db);
        outcome = await processClaim({ client, siteLimits: deps.siteLimits, uploadsDir: deps.uploadsDir, health: snapshot, ocrMode, signal: abort.signal }, claim);
      } catch (err) {
        await writeQuietly({ kind: "release", claim });
        log("error", { ...claimLogFields(claim), err: errorSummary(err) }, "extraction: processing a file failed");
        return end("error");
      }
      const write = outcome.write;
      try {
        const written = await deps.db.transaction(tx => writeExtractionResultInTx(tx, write, deps.txHooks));
        processed++;
        const fields = { ...claimLogFields(claim), outcome: written, ms: Math.round(performance.now() - startedAt) };
        log("info", outcome.code === null ? fields : { ...fields, errorCode: outcome.code }, "extraction: file handled");
      } catch (err) {
        // Counted, so a result that can never be stored ends as failed instead of being extracted again every round ahead of older files.
        await writeQuietly({ kind: "attempt_failed", claim, version: versionOf(snapshot.tool) });
        log("error", { ...claimLogFields(claim), err: errorSummary(err) }, "extraction: storing the result failed");
        return end("error");
      }
      if (outcome.endRound === "error") return end("error");
      if (outcome.endRound !== null) return end(outcome.endRound, outcome.endRound);
    }
  }

  function finishRound(result: RoundResult): RoundSummary {
    try {
      current = null;
      const rerun = rerunRequested;
      rerunRequested = false;
      // After clearing `current`, so a round the recheck starts can never find this one still running.
      if (result.endRound !== null) health.endRound(result.endRound);
      armRoundTimer();
      // A round asked for while this one ran may be for a file its last claim missed. Only "empty" reruns at once: an error round that
      // reran at once could loop while uploads keep arriving, and a round ended by the sidecar waits for the recheck.
      if (rerun && !stopped) {
        if (result.summary.endedBy === "empty") void runRound();
        else if (result.summary.endedBy === "error") scheduleKick();
      }
    } catch (err) {
      log("error", { err: errorSummary(err) }, "extraction: finishing a round failed");
    }
    return result.summary;
  }

  function runRound(): Promise<RoundSummary> {
    if (stopped) return Promise.resolve({ processed: 0, endedBy: "aborted" });
    if (current !== null) {
      rerunRequested = true;
      return Promise.resolve({ processed: 0, endedBy: "already_running" });
    }
    let ready = false;
    try {
      ready = health.canRun();
    } catch {
      /* treated as not ready */
    }
    if (!ready) {
      try {
        armRoundTimer();
      } catch {
        /* the next kick or health change starts a round */
      }
      return Promise.resolve({ processed: 0, endedBy: "not_ready" });
    }
    // The handlers run asynchronously, so `current` is set before finishRound can clear it.
    const round = executeRound()
      .catch((err: unknown): RoundResult => {
        log("error", { err: errorSummary(err) }, "extraction round failed");
        return { summary: { processed: 0, endedBy: "error" }, endRound: null };
      })
      .then(finishRound);
    current = round;
    return round;
  }

  health.onConnected(() => {
    if (started && !stopped) void runRound();
  });

  return {
    configured: true,
    status: () => health.snapshot(),
    kick() {
      try {
        scheduleKick();
      } catch (err) {
        log("warn", { err: errorSummary(err) }, "extraction: scheduling a round failed");
      }
    },
    start() {
      if (started || stopped) return;
      started = true;
      health.start();
      void runRound();
    },
    async stop() {
      if (!stopped) {
        stopped = true;
        clearRoundTimer();
        if (kickTimer !== null) {
          timers.clearTimeout(kickTimer);
          kickTimer = null;
        }
        health.stop();
        abort.abort();
      }
      await current;
    },
    runRound,
    async idle() {
      await current;
    },
    health: () => health,
  };
}
