import type { FastifyBaseLogger } from "fastify";
import type { ExporterConnection, ExporterFormat, ExporterSidecarMeta, ExporterStatusDto } from "@knotebook/shared";
import { createExporterClient, type ExporterClient, type ExporterRunOutcome } from "./client.js";
import { filterKnownFormats } from "./contract.js";

const HEALTH_POLL_OK_MS = 60_000;
const HEALTH_RETRY_INITIAL_MS = 15_000;
const HEALTH_RETRY_MAX_MS = 300_000;
const EXPORT_GRACE_MS = 10_000;

export interface ExporterService {
  readonly configured: boolean;
  start(): void;
  stop(): Promise<void>;
  recheck(): Promise<ExporterStatusDto>;
  snapshot(): ExporterStatusDto;
  availableFormats(): ExporterFormat[];
  exportBundle(format: ExporterFormat, zipPath: string, outPath: string, signal?: AbortSignal): Promise<ExporterRunOutcome>;
}

function notConfigured(): ExporterService {
  const snap: ExporterStatusDto = { status: "not_configured", checkedAt: null, sidecar: null };
  return {
    configured: false,
    start() {},
    async stop() {},
    async recheck() {
      return snap;
    },
    snapshot() {
      return snap;
    },
    availableFormats() {
      return [];
    },
    async exportBundle() {
      return { kind: "failed", message: "Document export plugin is not configured." };
    },
  };
}

export interface CreateExporterServiceDeps {
  exporter: { url: URL; secret: string } | null;
  log?: FastifyBaseLogger;
  client?: ExporterClient;
}

export function createExporterService(deps: CreateExporterServiceDeps): ExporterService {
  if (!deps.exporter && !deps.client) return notConfigured();
  const client = deps.client ?? createExporterClient(deps.exporter!.url, deps.exporter!.secret);

  let status: ExporterConnection = "unreachable";
  let checkedAt: string | null = null;
  let sidecar: ExporterSidecarMeta | null = null;
  let retryDelayMs = HEALTH_RETRY_INITIAL_MS;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let inFlight: Promise<ExporterStatusDto> | null = null;
  let activeAbort: AbortController | null = null;
  let activeConversions = 0;

  function clearTimer(): void {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  }

  function scheduleNext(ms: number): void {
    clearTimer();
    if (stopped) return;
    timer = setTimeout(() => {
      void runCheck();
    }, ms);
    timer.unref?.();
  }

  function currentSnapshot(): ExporterStatusDto {
    return {
      status,
      checkedAt,
      sidecar: sidecar ? { ...sidecar, formats: [...sidecar.formats], engines: { ...sidecar.engines } } : null,
    };
  }

  async function runCheck(): Promise<ExporterStatusDto> {
    if (inFlight) return inFlight;
    const ac = new AbortController();
    activeAbort = ac;
    const task = (async () => {
      const outcome = await client.checkHealth(ac.signal);
      if (stopped) return currentSnapshot();
      checkedAt = new Date().toISOString();
      if (outcome.kind === "ok") {
        status = "connected";
        retryDelayMs = HEALTH_RETRY_INITIAL_MS;
        const h = outcome.health;
        sidecar = {
          name: h.tool.name,
          release: h.tool.release,
          exporterVersion: h.tool.exporter_version,
          flavor: h.tool.flavor,
          engines: { ...h.engines },
          formats: filterKnownFormats(h.capabilities.formats),
          maxConcurrency: h.capabilities.max_concurrency,
          maxBodyBytes: h.limits.max_body_bytes,
          maxAssets: h.limits.max_assets,
          timeoutSec: h.limits.timeout_sec,
        };
        scheduleNext(HEALTH_POLL_OK_MS);
      } else {
        status = outcome.kind;
        if (outcome.kind === "unauthorized" || outcome.kind === "incompatible") {
          deps.log?.warn({ status: outcome.kind }, "Document exporter health check failed");
        }
        const delay = retryDelayMs;
        retryDelayMs = Math.min(HEALTH_RETRY_MAX_MS, retryDelayMs * 2);
        scheduleNext(delay);
      }
      return currentSnapshot();
    })().finally(() => {
      if (activeAbort === ac) activeAbort = null;
      if (inFlight === task) inFlight = null;
    });
    inFlight = task;
    return task;
  }

  return {
    configured: true,
    start() {
      stopped = false;
      void runCheck();
    },
    async stop() {
      stopped = true;
      clearTimer();
      activeAbort?.abort();
      if (inFlight) await inFlight.catch(() => {});
    },
    async recheck() {
      clearTimer();
      return runCheck();
    },
    snapshot() {
      return currentSnapshot();
    },
    availableFormats() {
      if (status !== "connected" || !sidecar) return [];
      return [...sidecar.formats];
    },
    async exportBundle(format, zipPath, outPath, signal) {
      if (signal?.aborted) return { kind: "aborted" };
      const limit = Math.max(1, sidecar?.maxConcurrency ?? 2);
      if (activeConversions >= limit) {
        return { kind: "busy", retryAfterSec: 15 };
      }
      activeConversions += 1;
      try {
        const timeoutMs = (sidecar?.timeoutSec ?? 60) * 1000 + EXPORT_GRACE_MS;
        const result = await client.exportBundle(format, zipPath, outPath, { signal, timeoutMs });
        if (result.kind === "unauthorized") {
          status = "unauthorized";
        }
        return result;
      } finally {
        activeConversions -= 1;
      }
    },
  };
}
