import { createReadStream, createWriteStream } from "node:fs";
import { rm, stat } from "node:fs/promises";
import http from "node:http";
import https from "node:https";
import type { ExporterFormat } from "@knotebook/shared";
import { exporterErrorSchema, exporterHealthSchema, type ExporterHealthPayload } from "./contract.js";

const HEALTH_BYTE_CAP = 1024 * 1024;
const ERROR_BYTE_CAP = 256 * 1024;
const DEFAULT_HEALTH_TIMEOUT_MS = 10_000;
const OUTPUT_MAX_BYTES = 256 * 1024 * 1024;

export type ExporterHealthOutcome =
  | { kind: "ok"; health: ExporterHealthPayload }
  | { kind: "unauthorized" }
  | { kind: "incompatible"; reason: string }
  | { kind: "unreachable"; reason: string };

export type ExporterRunOutcome =
  | { kind: "ok"; contentType: string; size: number }
  | { kind: "busy"; retryAfterSec: number }
  | { kind: "too_large" }
  | { kind: "unsupported_format" }
  | { kind: "unauthorized" }
  | { kind: "aborted" }
  | { kind: "failed"; message: string };

export interface ExporterClient {
  checkHealth(signal?: AbortSignal): Promise<ExporterHealthOutcome>;
  exportBundle(
    format: ExporterFormat,
    zipPath: string,
    outPath: string,
    opts: { signal?: AbortSignal; timeoutMs: number },
  ): Promise<ExporterRunOutcome>;
}

function readBoundedBuffer(res: http.IncomingMessage, maxBytes: number): Promise<Buffer | null> {
  return new Promise(resolve => {
    const chunks: Buffer[] = [];
    let total = 0;
    let settled = false;
    const done = (val: Buffer | null) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    res.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        res.destroy();
        done(null);
        return;
      }
      chunks.push(chunk);
    });
    res.on("end", () => done(Buffer.concat(chunks)));
    res.on("error", () => done(null));
    res.on("close", () => done(null));
  });
}

function writeBoundedFile(res: http.IncomingMessage, outPath: string, maxBytes: number): Promise<{ ok: true; size: number } | { ok: false; reason: string }> {
  return new Promise(resolve => {
    const ws = createWriteStream(outPath, { flags: "wx", mode: 0o600 });
    let total = 0;
    let settled = false;
    const done = (val: { ok: true; size: number } | { ok: false; reason: string }) => {
      if (settled) return;
      settled = true;
      resolve(val);
    };
    ws.on("error", () => {
      res.destroy();
      done({ ok: false, reason: "write_error" });
    });
    res.on("data", (chunk: Buffer) => {
      total += chunk.length;
      if (total > maxBytes) {
        res.destroy();
        ws.destroy();
        done({ ok: false, reason: "output_too_large" });
        return;
      }
      if (!ws.write(chunk)) {
        res.pause();
        ws.once("drain", () => res.resume());
      }
    });
    res.on("end", () => {
      ws.once("finish", () => done({ ok: true, size: total }));
      ws.end();
    });
    res.on("error", () => {
      ws.destroy();
      done({ ok: false, reason: "stream_error" });
    });
    res.on("close", () => {
      if (!res.complete) {
        ws.destroy();
        done({ ok: false, reason: "truncated" });
      }
    });
  });
}

export function createExporterClient(baseUrl: URL, secret: string, opts: { healthTimeoutMs?: number } = {}): ExporterClient {
  const transport = baseUrl.protocol === "https:" ? https : http;
  const authHeader = `Bearer ${secret}`;
  const healthTimeoutMs = opts.healthTimeoutMs ?? DEFAULT_HEALTH_TIMEOUT_MS;

  return {
    checkHealth(signal?: AbortSignal): Promise<ExporterHealthOutcome> {
      return new Promise(resolve => {
        let settled = false;
        const finish = (outcome: ExporterHealthOutcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          signal?.removeEventListener("abort", onAbort);
          resolve(outcome);
        };

        const req = transport.request(
          new URL("/v1/health", baseUrl),
          {
            method: "GET",
            agent: false,
            headers: { Authorization: authHeader, Accept: "application/json", Connection: "close" },
          },
          res => {
            void (async () => {
              const status = res.statusCode ?? 0;
              if (status === 401) {
                res.resume();
                finish({ kind: "unauthorized" });
                return;
              }
              const buf = await readBoundedBuffer(res, HEALTH_BYTE_CAP);
              if (!buf) {
                finish({ kind: "incompatible", reason: "health response too large or truncated" });
                return;
              }
              if (status !== 200) {
                finish({ kind: "unreachable", reason: `HTTP ${status}` });
                return;
              }
              let parsed: unknown;
              try {
                parsed = JSON.parse(buf.toString("utf8"));
              } catch {
                finish({ kind: "incompatible", reason: "invalid JSON" });
                return;
              }
              const checked = exporterHealthSchema.safeParse(parsed);
              if (!checked.success) {
                finish({ kind: "incompatible", reason: "contract mismatch" });
                return;
              }
              finish({ kind: "ok", health: checked.data });
            })();
          },
        );

        const onAbort = () => {
          req.destroy();
          finish({ kind: "unreachable", reason: "aborted" });
        };
        const timer = setTimeout(() => {
          req.destroy();
          finish({ kind: "unreachable", reason: "timeout" });
        }, healthTimeoutMs);
        timer.unref?.();

        if (signal?.aborted) {
          onAbort();
          return;
        }
        signal?.addEventListener("abort", onAbort, { once: true });
        req.on("error", err => finish({ kind: "unreachable", reason: err.message }));
        req.end();
      });
    },

    async exportBundle(format, zipPath, outPath, runOpts): Promise<ExporterRunOutcome> {
      const zipStat = await stat(zipPath);
      return new Promise(resolve => {
        let settled = false;
        let readStream: ReturnType<typeof createReadStream> | null = null;
        const finish = (outcome: ExporterRunOutcome) => {
          if (settled) return;
          settled = true;
          clearTimeout(timer);
          runOpts.signal?.removeEventListener("abort", onAbort);
          readStream?.destroy();
          if (outcome.kind !== "ok") {
            void rm(outPath, { force: true }).catch(() => {});
          }
          resolve(outcome);
        };

        const targetUrl = new URL(`/v1/export?format=${encodeURIComponent(format)}`, baseUrl);
        const req = transport.request(
          targetUrl,
          {
            method: "POST",
            agent: false,
            headers: {
              Authorization: authHeader,
              "Content-Type": "application/zip",
              "Content-Length": String(zipStat.size),
              Connection: "close",
            },
          },
          res => {
            void (async () => {
              const status = res.statusCode ?? 0;
              if (status === 200) {
                const written = await writeBoundedFile(res, outPath, OUTPUT_MAX_BYTES);
                if (!written.ok) {
                  finish(written.reason === "output_too_large" ? { kind: "too_large" } : { kind: "failed", message: "Export download was interrupted." });
                  return;
                }
                const ct = typeof res.headers["content-type"] === "string" ? res.headers["content-type"] : "application/octet-stream";
                finish({ kind: "ok", contentType: ct, size: written.size });
                return;
              }
              const retryRaw = res.headers["retry-after"];
              const retryAfterSec = typeof retryRaw === "string" && /^\d+$/.test(retryRaw) ? Math.max(1, Number(retryRaw)) : 5;
              const buf = await readBoundedBuffer(res, ERROR_BYTE_CAP);
              let errMsg = `Exporter returned HTTP ${status}.`;
              if (buf) {
                try {
                  const parsed = exporterErrorSchema.safeParse(JSON.parse(buf.toString("utf8")));
                  if (parsed.success) errMsg = parsed.data.error.message;
                } catch {
                  // non-JSON error body
                }
              }
              if (status === 401) finish({ kind: "unauthorized" });
              else if (status === 413) finish({ kind: "too_large" });
              else if (status === 415) finish({ kind: "unsupported_format" });
              else if (status === 503) finish({ kind: "busy", retryAfterSec });
              else finish({ kind: "failed", message: errMsg });
            })();
          },
        );

        const onAbort = () => {
          req.destroy();
          finish({ kind: "aborted" });
        };
        const timer = setTimeout(() => {
          req.destroy();
          finish({ kind: "failed", message: "Export timed out." });
        }, runOpts.timeoutMs);
        timer.unref?.();

        if (runOpts.signal?.aborted) {
          onAbort();
          return;
        }
        runOpts.signal?.addEventListener("abort", onAbort, { once: true });
        req.on("error", () => {
          if (runOpts.signal?.aborted) finish({ kind: "aborted" });
          else finish({ kind: "failed", message: "Could not reach document export plugin." });
        });

        readStream = createReadStream(zipPath);
        readStream.on("error", () => {
          req.destroy();
          finish({ kind: "failed", message: "Failed to read export bundle." });
        });
        readStream.pipe(req);
      });
    },
  };
}
