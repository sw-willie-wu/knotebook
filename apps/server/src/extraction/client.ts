import http, { type ClientRequest } from "node:http";
import https from "node:https";
import type { Readable } from "node:stream";
import { pipeline } from "node:stream/promises";
import {
  errorBodySchema, extractSuccessSchema, healthSchema, MAX_SEGMENTS,
  type ExtractorHealth, type ExtractorTool, type ExtractSuccess,
} from "./contract.js";
import { sendAllowanceMs } from "./effective-limit.js";

export type HealthOutcome =
  | { kind: "ok"; health: ExtractorHealth }
  | { kind: "unauthorized" }
  | { kind: "incompatible" }
  | { kind: "unreachable" };

export type ExtractOutcome =
  | { kind: "ok"; body: ExtractSuccess }
  | { kind: "final"; status: 413 | 415 | 422; code: string; tool: ExtractorTool }
  | { kind: "not_sent" }
  | { kind: "busy" }
  | { kind: "unauthorized" }
  | { kind: "bad_request" }
  | { kind: "fault"; reason: "disconnected" | "internal" | "timeout" | "bad_response" | "unexpected_status" }
  | { kind: "aborted" };

export interface ExtractRequest {
  body: Readable;
  size: number;
  mime: string;
  ocr: "auto" | "off";
  maxPages: number;
  maxChars: number;
  /** Only for an extractor that offers `capabilities.resume`. */
  fromPage?: number;
  timeoutMs: number;
  signal: AbortSignal;
}

export interface ExtractorClient {
  health(signal?: AbortSignal): Promise<HealthOutcome>;
  /** Always consumes or destroys `req.body`. */
  extract(req: ExtractRequest): Promise<ExtractOutcome>;
}

export interface ExtractorClientOptions {
  /** Added to `timeoutMs` and the time to send the file so the sidecar's own deadline fires first. */
  graceMs?: number;
  healthTimeoutMs?: number;
}

const HEALTH_BYTE_CAP = 1024 * 1024;

export function responseByteCap(maxChars: number): number {
  return 4 * maxChars + 1024 * MAX_SEGMENTS + 1024 * 1024;
}

type AbortCause = "caller" | "timeout";

type Exchange =
  | { kind: "unbuildable" }
  | { kind: "no_status"; connected: boolean; abortedBy?: AbortCause }
  | { kind: "status"; status: number }
  | { kind: "body"; status: number; body: Buffer }
  | { kind: "body_broken"; abortedBy?: AbortCause }
  | { kind: "body_too_big" };

interface ExchangeOptions {
  url: URL;
  method: "GET" | "POST";
  headers: Record<string, string>;
  body?: Readable;
  needsBody: (status: number) => boolean;
  byteCap: number;
  deadlineMs: number;
  signal?: AbortSignal;
}

/**
 * Resolves only once the response side is finished and the request body pipeline has settled, so the file stream
 * is closed by the time the caller sees a result. A status that needs no body is final as soon as it arrives:
 * the upload failing afterwards (the sidecar answered early and closed) does not change it.
 */
function exchange(o: ExchangeOptions): Promise<Exchange> {
  return new Promise<Exchange>(resolve => {
    const isHttps = o.url.protocol === "https:";
    let req: ClientRequest;
    try {
      req = (isHttps ? https : http).request(o.url, { method: o.method, headers: o.headers, agent: false });
    } catch {
      o.body?.destroy();
      resolve({ kind: "unbuildable" });
      return;
    }

    let connected = false;
    let abortedBy: AbortCause | undefined;
    let gotResponse = false;
    let done: Exchange | undefined;
    let pipelineSettled = o.body === undefined;
    let resolved = false;

    const stop = (cause: AbortCause) => {
      abortedBy ??= cause;
      req.destroy(new Error(`extractor request ${cause}`));
    };
    const timer = setTimeout(() => stop("timeout"), o.deadlineMs);
    const onAbort = () => stop("caller");
    o.signal?.addEventListener("abort", onAbort, { once: true });

    const finish = () => {
      if (resolved || done === undefined || !pipelineSettled) return;
      resolved = true;
      clearTimeout(timer);
      o.signal?.removeEventListener("abort", onAbort);
      resolve(done);
    };
    const complete = (result: Exchange) => {
      if (done !== undefined) return;
      done = result;
      if (!pipelineSettled) req.destroy();
      finish();
    };

    // Outcomes come from the response and close events; this only keeps a late socket error from being unhandled.
    req.on("error", () => {});
    req.once("socket", socket => {
      socket.once(isHttps ? "secureConnect" : "connect", () => { connected = true; });
    });
    req.once("close", () => {
      if (!gotResponse) complete({ kind: "no_status", connected, abortedBy });
    });

    req.once("response", res => {
      gotResponse = true;
      res.on("error", () => {});
      const status = res.statusCode ?? 0;
      if (!o.needsBody(status)) {
        res.once("end", () => complete({ kind: "status", status }));
        res.once("close", () => complete({ kind: "status", status }));
        res.resume();
        return;
      }
      const declared = Number(res.headers["content-length"]);
      if (Number.isFinite(declared) && declared > o.byteCap) {
        complete({ kind: "body_too_big" });
        res.destroy();
        return;
      }
      const chunks: Buffer[] = [];
      let total = 0;
      res.on("data", (chunk: Buffer) => {
        total += chunk.length;
        if (total > o.byteCap) {
          complete({ kind: "body_too_big" });
          res.destroy();
          return;
        }
        chunks.push(chunk);
      });
      res.once("end", () => complete({ kind: "body", status, body: Buffer.concat(chunks) }));
      res.once("close", () => {
        if (!res.complete) complete({ kind: "body_broken", abortedBy });
      });
    });

    if (o.body) {
      pipeline(o.body, req).catch(() => {}).finally(() => {
        pipelineSettled = true;
        finish();
      });
    } else {
      req.end();
    }
  });
}

function parseJson(buf: Buffer): unknown {
  try {
    return JSON.parse(buf.toString("utf8"));
  } catch {
    return undefined;
  }
}

const NEEDS_BODY = new Set([200, 413, 415, 422]);

function classifyExtract(r: Exchange): ExtractOutcome {
  switch (r.kind) {
    // Node rejected the request before sending it (an invalid header value): like a 400 it is a setup mismatch that
    // retrying cannot fix, and the file is not to blame.
    case "unbuildable":
      return { kind: "bad_request" };
    case "no_status":
      if (r.abortedBy === "caller") return { kind: "aborted" };
      // Before the socket connects no byte of the file has left, so the attempt does not count against the file.
      if (!r.connected) return { kind: "not_sent" };
      if (r.abortedBy === "timeout") return { kind: "fault", reason: "timeout" };
      return { kind: "fault", reason: "disconnected" };
    case "status":
      switch (r.status) {
        case 400: return { kind: "bad_request" };
        case 401: return { kind: "unauthorized" };
        case 503: return { kind: "busy" };
        case 500: return { kind: "fault", reason: "internal" };
        default: return { kind: "fault", reason: "unexpected_status" };
      }
    case "body_too_big":
      return { kind: "fault", reason: "bad_response" };
    case "body_broken":
      if (r.abortedBy === "caller") return { kind: "aborted" };
      if (r.abortedBy === "timeout") return { kind: "fault", reason: "timeout" };
      return { kind: "fault", reason: "disconnected" };
    case "body": {
      const json = parseJson(r.body);
      if (r.status === 200) {
        const parsed = extractSuccessSchema.safeParse(json);
        return parsed.success ? { kind: "ok", body: parsed.data } : { kind: "fault", reason: "bad_response" };
      }
      const parsed = errorBodySchema.safeParse(json);
      if (!parsed.success || parsed.data.tool === undefined) return { kind: "fault", reason: "bad_response" };
      return { kind: "final", status: r.status as 413 | 415 | 422, code: parsed.data.error.code, tool: parsed.data.tool };
    }
  }
}

function classifyHealth(r: Exchange): HealthOutcome {
  if (r.kind === "unbuildable") return { kind: "incompatible" };
  if (r.kind === "status") return r.status === 401 ? { kind: "unauthorized" } : { kind: "unreachable" };
  if (r.kind === "body_too_big") return { kind: "incompatible" };
  if (r.kind !== "body") return { kind: "unreachable" };
  const parsed = healthSchema.safeParse(parseJson(r.body));
  if (!parsed.success || !parsed.data.spec_versions.includes(1)) return { kind: "incompatible" };
  return { kind: "ok", health: parsed.data };
}

export function createExtractorClient(cfg: { url: URL; secret: string }, opts: ExtractorClientOptions = {}): ExtractorClient {
  const graceMs = opts.graceMs ?? 10_000;
  const healthTimeoutMs = opts.healthTimeoutMs ?? 10_000;
  const authorization = `Bearer ${cfg.secret}`;

  return {
    async health(signal) {
      if (signal?.aborted) return { kind: "unreachable" };
      const r = await exchange({
        url: new URL("/v1/health", cfg.url), method: "GET", headers: { Authorization: authorization },
        needsBody: status => status === 200, byteCap: HEALTH_BYTE_CAP, deadlineMs: healthTimeoutMs, signal,
      });
      return classifyHealth(r);
    },

    async extract(req) {
      if (req.signal.aborted) {
        req.body.destroy();
        return { kind: "aborted" };
      }
      const url = new URL("/v1/extract", cfg.url);
      url.searchParams.set("ocr", req.ocr);
      url.searchParams.set("max_pages", String(req.maxPages));
      url.searchParams.set("max_chars", String(req.maxChars));
      url.searchParams.set("timeout_ms", String(req.timeoutMs));
      if (req.fromPage !== undefined) url.searchParams.set("from_page", String(req.fromPage));
      const r = await exchange({
        url, method: "POST", body: req.body, signal: req.signal,
        headers: {
          Authorization: authorization,
          "Content-Type": "application/octet-stream",
          "Content-Length": String(req.size),
          "X-Knotebook-Mime": req.mime,
        },
        needsBody: status => NEEDS_BODY.has(status),
        byteCap: responseByteCap(req.maxChars),
        deadlineMs: req.timeoutMs + graceMs + sendAllowanceMs(req.size),
      });
      return classifyExtract(r);
    },
  };
}
