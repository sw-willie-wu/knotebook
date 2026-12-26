import http from "node:http";
import type { AddressInfo } from "node:net";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { onTestFinished } from "vitest";

const here = path.dirname(fileURLToPath(import.meta.url));
export const CHAT_SSE_DIR = path.join(here, "__fixtures__", "chat-sse");

export type ChatRequestBody = { model: string; stream: boolean; messages: Array<Record<string, unknown>>; tools?: Array<{ type: string; function: { name: string } }>; [k: string]: unknown };
export type FakeHandler = (body: ChatRequestBody, res: http.ServerResponse, n: number) => void;
export interface FakeUpstream { baseUrl: string; requests: ChatRequestBody[]; raw: string[]; headers: http.IncomingHttpHeaders[] }

export async function startFakeUpstream(handler: FakeHandler): Promise<FakeUpstream> {
  const requests: ChatRequestBody[] = [];
  const raws: string[] = [];
  const headers: http.IncomingHttpHeaders[] = [];
  const server = http.createServer((req, res) => {
    let raw = "";
    req.setEncoding("utf8");
    req.on("data", c => (raw += c));
    req.on("end", () => {
      const body = JSON.parse(raw) as ChatRequestBody;
      raws.push(raw);
      requests.push(body);
      headers.push(req.headers);
      handler(body, res, requests.length);
    });
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  onTestFinished(
    () =>
      new Promise<void>(resolve => {
        server.closeAllConnections();
        server.close(() => resolve());
      }),
  );
  return { baseUrl: `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1`, requests, raw: raws, headers };
}

export const c = (delta: Record<string, unknown>, finish: string | null = null) => ({ choices: [{ index: 0, delta, finish_reason: finish }] });

export function writeSse(res: http.ServerResponse, events: unknown[], opts: { done?: boolean; keepOpen?: boolean } = {}): void {
  res.writeHead(200, { "content-type": "text/event-stream" });
  for (const e of events) res.write(`data: ${JSON.stringify(e)}\n\n`);
  if (opts.done !== false) res.write("data: [DONE]\n\n");
  if (!opts.keepOpen) res.end();
}

/** Byte offsets let a test split inside one event or one UTF-8 character. */
export function writeFixture(res: http.ServerResponse, file: string, splitAt: number[] = [], opts: { keepOpen?: boolean } = {}): void {
  const bytes = readFileSync(path.join(CHAT_SSE_DIR, file));
  res.writeHead(200, { "content-type": "text/event-stream" });
  const cuts = [0, ...splitAt, bytes.length];
  let i = 0;
  // Pieces written in the same tick can reach the client as one read; a timer between them keeps the cut a real read boundary.
  const next = (): void => {
    if (res.destroyed) return;
    res.write(bytes.subarray(cuts[i], cuts[i + 1]));
    i++;
    if (i < cuts.length - 1) setTimeout(next, 10);
    else if (!opts.keepOpen) res.end();
  };
  next();
}

export const textReply = (text: string) => [c({ content: text }), c({}, "stop")];
export const emptyReply = () => [c({ reasoning_content: "." }), c({}, "stop")];
export const callReply = (name: string, args: unknown, id = `call_${name}`) => [
  c({ tool_calls: [{ index: 0, id, type: "function", function: { name, arguments: JSON.stringify(args) } }] }),
  c({}, "tool_calls"),
];

const RECORDED_DIR = path.join(here, "__fixtures__", "chat-recorded");
type RecordedMeta = { responses: Array<{ status: number; contentType: string }> };
const recordedMeta = (label: string) => JSON.parse(readFileSync(path.join(RECORDED_DIR, `${label}.json`), "utf8")) as RecordedMeta;

export type RecordedToolResult =
  | "unknown_tool" | "invalid_arguments_schema" | "invalid_arguments_json" | "budget_exhausted"
  | "sections" | "sections_not_sent_split" | "sections_not_sent_budget" | "sections_truncated_budget" | "sections_not_sent_truncated_budget"
  | "section_not_found" | "outline_ignored";
export interface RecordedStrings {
  system: string;
  tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>;
  step0User: string;
  closing: string;
  check: { user: string; tools: Array<{ name: string; description: string; parameters: Record<string, unknown> }>; toolResult: string; closing: string };
  toolResults: Record<RecordedToolResult, string>;
}
// Sent after the recording: the recorded closing message plus this sentence is what the server sends now.
export const CLOSING_ADDED = " Answer in the language and script of the user's question, unless they asked for another.";
export const recordedStrings = (): RecordedStrings => JSON.parse(readFileSync(path.join(RECORDED_DIR, "model-strings.json"), "utf8")) as RecordedStrings;

// An independent reading of a recorded response, so expected requests in tests don't come from the code under test.
export type Recorded = { text: string; reasoning: { field: "reasoning_content" | "reasoning"; text: string } | null; calls: Array<{ id: string; name: string; argsText: string }> };
export function recorded(label: string, n: number): Recorded {
  const lines = readFileSync(path.join(RECORDED_DIR, `${label}.${String(n).padStart(2, "0")}.sse`), "utf8").split("\n").filter(l => l.startsWith("data: {"));
  let text = "";
  let rc = "";
  let r = "";
  const calls: Recorded["calls"] = [];
  for (const l of lines) {
    const d = (JSON.parse(l.slice(6)) as { choices?: Array<{ delta?: Record<string, unknown> }> }).choices?.[0]?.delta ?? {};
    if (typeof d.content === "string") text += d.content;
    if (typeof d.reasoning_content === "string") rc += d.reasoning_content;
    if (typeof d.reasoning === "string") r += d.reasoning;
    for (const tc of (d.tool_calls ?? []) as Array<{ index: number; id?: string; function?: { name?: string; arguments?: string } }>) {
      if (typeof tc.index !== "number") throw new Error(`${label} #${n}: a tool call piece without index`);
      const c = (calls[tc.index] ??= { id: "", name: "", argsText: "" });
      c.id += tc.id ?? "";
      c.name += tc.function?.name ?? "";
      c.argsText += tc.function?.arguments ?? "";
    }
  }
  return { text, reasoning: rc ? { field: "reasoning_content", text: rc } : r ? { field: "reasoning", text: r } : null, calls };
}

/** One SSE event per write; `gapMs` spaces the events out for the idle and time-limit cases; `keepOpen` leaves the response open after the last event. */
export function writeRecorded(res: http.ServerResponse, label: string, n: number, opts: { gapMs?: number; keepOpen?: boolean } = {}): void {
  const rec = recordedMeta(label).responses[n - 1];
  if (rec === undefined) throw new Error(`${label} has no response ${n}`);
  const text = readFileSync(path.join(RECORDED_DIR, `${label}.${String(n).padStart(2, "0")}.sse`), "utf8");
  res.writeHead(rec.status, { "content-type": rec.contentType || "text/event-stream" });
  if (rec.status !== 200) {
    res.end(text);
    return;
  }
  const events = text.split("\n\n").filter(e => e.trim() !== "").map(e => `${e}\n\n`);
  const finish = () => {
    if (!opts.keepOpen && !res.destroyed) res.end();
  };
  if (!opts.gapMs) {
    for (const e of events) res.write(e);
    finish();
    return;
  }
  let timer: NodeJS.Timeout | undefined;
  const next = (i: number) => {
    if (res.destroyed) return;
    if (i >= events.length) return finish();
    res.write(events[i]!);
    timer = setTimeout(() => next(i + 1), opts.gapMs);
  };
  res.on("close", () => clearTimeout(timer));
  timer = setTimeout(() => next(0), opts.gapMs);
}

/** Serves the label's responses in order, then `after`. Request bodies are not compared: they were recorded with other limits and `max_tokens`. */
export async function startReplay(label: string, after?: FakeHandler, opts: { gapMs?: number; keepOpen?: boolean } = {}): Promise<FakeUpstream> {
  const count = recordedMeta(label).responses.length;
  return startFakeUpstream((body, res, n) => {
    if (n <= count) return writeRecorded(res, label, n, opts);
    if (after) return after(body, res, n);
    res.writeHead(599);
    res.end("replay: no more recorded responses");
  });
}
