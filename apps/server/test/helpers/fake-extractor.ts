import { readFileSync } from "node:fs";
import http, { STATUS_CODES, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import net, { type AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { ExtractorHealth } from "../../src/extraction/contract.js";

export const EXAMPLES_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../../extractor/contract/v1/examples");

export function loadExample(name: string): unknown {
  return JSON.parse(readFileSync(path.join(EXAMPLES_DIR, `${name}.json`), "utf8"));
}

export type FakeBehavior =
  | { json: { status: number; body: unknown; delayMs?: number } }
  | { answer: (query: URLSearchParams) => unknown }
  | { respondEarlyWithoutDrain: { status: number; body: unknown; delayMs?: number } }
  | { partialBody: { status: number; bytes: number } }
  | { destroyAfterBody: true }
  | { destroyBeforeResponse: true }
  | { rawBody: string; status: number }
  | { hugeBody: number; chunked?: boolean }
  | { hang: true };

export interface FakeRequest {
  path: string;
  query: URLSearchParams;
  headers: IncomingHttpHeaders;
  bodyBytes: number;
  /** Only for `hugeBody`: bytes the fake managed to write before the client went away. */
  responseBytesSent?: number;
}

export interface FakeExtractor {
  url: URL;
  secret: string;
  health: ExtractorHealth;
  enqueue(...behaviors: FakeBehavior[]): void;
  setDefault(b: FakeBehavior): void;
  requests: FakeRequest[];
  maxInFlight: number;
  close(): Promise<void>;
}

const HEALTH_PATH = "/v1/health";
const HEADER_END = Buffer.from("\r\n\r\n");

function parseHead(head: string): { method: string; target: string; headers: IncomingHttpHeaders } {
  const [requestLine = "", ...lines] = head.split("\r\n");
  const [method = "", target = ""] = requestLine.split(" ");
  const headers: IncomingHttpHeaders = {};
  for (const line of lines) {
    const i = line.indexOf(":");
    if (i > 0) headers[line.slice(0, i).trim().toLowerCase()] = line.slice(i + 1).trim();
  }
  return { method, target, headers };
}

function exampleFor(status: number): unknown {
  if (status === 200) return loadExample("extract.done");
  try {
    return loadExample(`error.${status}`);
  } catch {
    return { schema_version: 1, error: { code: "unknown", message: "fake" } };
  }
}

export async function startFakeExtractor(opts: { secret?: string; health?: ExtractorHealth } = {}): Promise<FakeExtractor> {
  const secret = opts.secret ?? "fake-extractor-secret-0123456789abcdef";
  const queue: FakeBehavior[] = [];
  let fallback: FakeBehavior = { json: { status: 200, body: loadExample("extract.done") } };
  const sockets = new Set<net.Socket>();
  const timers = new Set<NodeJS.Timeout>();
  const assigned = new WeakMap<net.Socket, { behavior: FakeBehavior; record: FakeRequest }>();
  let inFlight = 0;

  const later = (ms: number, fn: () => void) => {
    const t = setTimeout(() => { timers.delete(t); fn(); }, ms);
    timers.add(t);
  };

  const fake: FakeExtractor = {
    url: new URL("http://127.0.0.1"),
    secret,
    health: opts.health ?? (loadExample("health.standard") as ExtractorHealth),
    enqueue: (...behaviors) => { queue.push(...behaviors); },
    setDefault: b => { fallback = b; },
    requests: [],
    maxInFlight: 0,
    close: async () => {
      for (const t of timers) clearTimeout(t);
      for (const s of sockets) s.destroy();
      await new Promise<void>(resolve => outer.close(() => resolve()));
    },
  };

  const trackInFlight = (socket: net.Socket) => {
    inFlight += 1;
    fake.maxInFlight = Math.max(fake.maxInFlight, inFlight);
    socket.once("close", () => { inFlight -= 1; });
  };

  const sendJson = (res: ServerResponse, status: number, body: unknown) => {
    const payload = Buffer.from(JSON.stringify(body), "utf8");
    res.writeHead(status, { "Content-Type": "application/json", "Content-Length": payload.length, Connection: "close" });
    res.end(payload);
  };

  const readBody = (req: IncomingMessage, record: FakeRequest, then: () => void) => {
    req.on("data", (chunk: Buffer) => { record.bodyBytes += chunk.length; });
    req.once("end", then);
  };

  const inner = http.createServer((req, res) => {
    const socket = req.socket;
    const url = new URL(req.url ?? "/", "http://fake");
    const slot = assigned.get(socket)!;
    const record = slot.record;
    record.headers = req.headers;

    if (req.headers.authorization !== `Bearer ${secret}`) {
      readBody(req, record, () => sendJson(res, 401, loadExample("error.401")));
      return;
    }
    if (url.pathname === HEALTH_PATH) {
      readBody(req, record, () => sendJson(res, 200, fake.health));
      return;
    }

    const behavior = slot.behavior;
    if ("destroyBeforeResponse" in behavior) {
      socket.destroy();
      return;
    }
    readBody(req, record, () => {
      if ("json" in behavior) {
        const { status, body, delayMs } = behavior.json;
        if (delayMs) later(delayMs, () => sendJson(res, status, body));
        else sendJson(res, status, body);
      } else if ("answer" in behavior) {
        sendJson(res, 200, behavior.answer(record.query));
      } else if ("partialBody" in behavior) {
        const full = Buffer.from(JSON.stringify(exampleFor(behavior.partialBody.status)), "utf8");
        if (behavior.partialBody.bytes >= full.length) throw new Error("partialBody.bytes must be shorter than the body");
        res.writeHead(behavior.partialBody.status, { "Content-Type": "application/json", "Content-Length": full.length, Connection: "close" });
        res.write(full.subarray(0, behavior.partialBody.bytes), () => socket.destroy());
      } else if ("destroyAfterBody" in behavior) {
        socket.destroy();
      } else if ("rawBody" in behavior) {
        const payload = Buffer.from(behavior.rawBody, "utf8");
        res.writeHead(behavior.status, { "Content-Type": "application/json", "Content-Length": payload.length, Connection: "close" });
        res.end(payload);
      } else if ("hugeBody" in behavior) {
        const total = behavior.hugeBody;
        const chunk = Buffer.alloc(64 * 1024, 0x20);
        record.responseBytesSent = 0;
        res.writeHead(200, { "Content-Type": "application/json", ...(behavior.chunked ? {} : { "Content-Length": total }), Connection: "close" });
        const pump = () => {
          while (record.responseBytesSent! < total && !socket.destroyed) {
            const piece = chunk.subarray(0, Math.min(chunk.length, total - record.responseBytesSent!));
            record.responseBytesSent! += piece.length;
            if (!res.write(piece)) { res.once("drain", pump); return; }
          }
          if (!socket.destroyed) res.end();
        };
        pump();
      }
      // `hang`: read the body and never answer.
    });
  });

  // An http.Server handler cannot answer without draining: with `Connection: close` Node closes the socket right
  // after `res.end()` while unread request bytes are still queued, and the client gets a reset before the response.
  const respondEarly = (socket: net.Socket, b: { status: number; body: unknown; delayMs?: number }) => {
    socket.pause();
    const payload = Buffer.from(JSON.stringify(b.body), "utf8");
    const head = `HTTP/1.1 ${b.status} ${STATUS_CODES[b.status] ?? "Unknown"}\r\nContent-Type: application/json\r\n`
      + `Content-Length: ${payload.length}\r\nConnection: close\r\n\r\n`;
    socket.write(Buffer.concat([Buffer.from(head, "latin1"), payload]));
    later(b.delayMs ?? 200, () => socket.resetAndDestroy());
  };

  const outer = net.createServer(socket => {
    sockets.add(socket);
    socket.once("close", () => sockets.delete(socket));
    socket.on("error", () => {});
    let buffered = Buffer.alloc(0);
    const onData = (chunk: Buffer) => {
      buffered = Buffer.concat([buffered, chunk]);
      const end = buffered.indexOf(HEADER_END);
      if (end < 0) return;
      socket.removeListener("data", onData);
      socket.pause();
      const { target, headers } = parseHead(buffered.subarray(0, end).toString("latin1"));
      const url = new URL(target, "http://fake");
      const record: FakeRequest = { path: url.pathname, query: url.searchParams, headers, bodyBytes: 0 };
      fake.requests.push(record);
      let behavior = fallback;
      if (url.pathname !== HEALTH_PATH) {
        trackInFlight(socket);
        behavior = queue.shift() ?? fallback;
        if ("respondEarlyWithoutDrain" in behavior) {
          record.bodyBytes = buffered.length - end - HEADER_END.length;
          respondEarly(socket, behavior.respondEarlyWithoutDrain);
          return;
        }
      }
      assigned.set(socket, { behavior, record });
      socket.unshift(buffered);
      inner.emit("connection", socket);
      socket.resume();
    };
    socket.on("data", onData);
  });

  await new Promise<void>(resolve => outer.listen(0, "127.0.0.1", () => resolve()));
  fake.url = new URL(`http://127.0.0.1:${(outer.address() as AddressInfo).port}`);
  return fake;
}
