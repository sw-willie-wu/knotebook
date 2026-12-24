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
