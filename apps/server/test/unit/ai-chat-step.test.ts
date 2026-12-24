import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildChatRequestBody, streamChatStep, UpstreamError, UpstreamLineTooLongError, UpstreamResponseTooLargeError, type ChatStepOpts } from "../../src/ai/upstream.js";
import { c, startFakeUpstream, writeFixture, writeSse } from "./chat-upstream-fake.js";

const opts = (baseUrl: string, over: Partial<ChatStepOpts> = {}): ChatStepOpts => ({
  baseUrl,
  body: buildChatRequestBody({ model: "m", messages: [{ role: "user", content: "q" }], tools: [{ name: "list_notes", description: "d", parameters: { type: "object", properties: {} } }] }),
  step: 1,
  signal: new AbortController().signal,
  onText: () => undefined,
  onToolCall: () => undefined,
  onActivity: () => undefined,
  ...over,
});

async function step(file: string, o: { split?: number[]; keepOpen?: boolean; stepNo?: number } = {}) {
  const up = await startFakeUpstream((_b, res) => writeFixture(res, file, o.split, { keepOpen: o.keepOpen }));
  const texts: string[] = [];
  let toolCallSignals = 0;
  const out = await streamChatStep(opts(up.baseUrl, { step: o.stepNo ?? 1, onText: t => texts.push(t), onToolCall: () => toolCallSignals++ }));
  return { out, texts, toolCallSignals };
}

describe("buildChatRequestBody", () => {
  it("sends model, stream, messages and tools only; no tool_choice, temperature, max_tokens or stream_options", () => {
    const body = JSON.parse(buildChatRequestBody({ model: "m", messages: [{ role: "user", content: "q" }], tools: [{ name: "t", description: "d", parameters: {} }] }));
    expect(Object.keys(body).sort()).toEqual(["messages", "model", "stream", "tools"]);
    expect(body.tools).toEqual([{ type: "function", function: { name: "t", description: "d", parameters: {} } }]);
    expect(Object.keys(JSON.parse(buildChatRequestBody({ model: "m", messages: [] }))).sort()).toEqual(["messages", "model", "stream"]);
  });

  it("sends only name, description and parameters of each tool, and no tools key for an empty list", () => {
    const tool = { name: "t", description: "d", parameters: { type: "object" }, run: () => undefined, extra: 1 };
    const body = JSON.parse(buildChatRequestBody({ model: "m", messages: [], tools: [tool] }));
    expect(body.tools).toEqual([{ type: "function", function: { name: "t", description: "d", parameters: { type: "object" } } }]);
    expect(Object.keys(JSON.parse(buildChatRequestBody({ model: "m", messages: [], tools: [] })))).not.toContain("tools");
  });
});

describe("streamChatStep tolerance fixtures", () => {
  it("plain text", async () => {
    const { out, texts } = await step("plain.sse");
    expect(out).toEqual({ text: "Hello, world", calls: [], finishReason: "stop", reasoning: null });
    expect(texts.join("")).toBe("Hello, world");
  });

  it("one tool call accumulated by index; onToolCall fires once", async () => {
    const { out, toolCallSignals } = await step("one-tool.sse");
    expect(out.calls).toEqual([{ id: "call_a", name: "search_notes", argsText: '{"query":"rain"}' }]);
    expect(toolCallSignals).toBe(1);
  });

  it("arguments split per character, and the HTTP body split inside one UTF-8 character, stay intact", async () => {
    const raw = readFileSync(new URL("./__fixtures__/chat-sse/fragments.sse", import.meta.url));
    const cut = raw.indexOf(Buffer.from("🌧")) + 2;
    const { out } = await step("fragments.sse", { split: [cut] });
    expect(JSON.parse(out.calls[0]!.argsText)).toEqual({ note_id: "0b0c2f7e-8d1a-4e3b-9c6f-2a7d4e1b8c91", section_id: "_top", q: '春"雨🌧\\n' });
  });

  it("reasoning only in `reasoning` is echoed as reasoning", async () => {
    expect((await step("reasoning-field.sse")).out.reasoning).toEqual({ field: "reasoning", text: "think think think " });
  });

  it.each([
    ["two-tools.sse", [{ id: "call_0", name: "list_notes", argsText: "{}" }, { id: "call_1", name: "search_notes", argsText: '{"query":"a"}' }], "tool_calls"],
    ["whole-args.sse", [{ id: "call_w", name: "list_notes", argsText: '{"limit":3}' }], "tool_calls"],
    ["no-index.sse", [{ id: "call_n", name: "list_notes", argsText: '{"limit":2}' }], "tool_calls"],
    ["finish-stop-with-tools.sse", [{ id: "call_l", name: "list_notes", argsText: "{}" }], "stop"],
    ["finish-missing.sse", [{ id: "call_l", name: "list_notes", argsText: "{}" }], null],
    ["args-object.sse", [{ id: "call_o", name: "list_notes", argsText: '{"limit":1}' }], "tool_calls"],
  ])("%s: calls and finish reason", async (file, calls, finish) => {
    const { out } = await step(file);
    expect(out.calls).toEqual(calls);
    expect(out.finishReason).toBe(finish);
  });

  it("text before a tool call is kept and streamed, and the call still comes through", async () => {
    const { out, texts } = await step("content-and-tool.sse");
    expect(out.text).toBe("讓我查一下。");
    expect(texts).toEqual(["讓我查一下。"]);
    expect(out.calls).toEqual([{ id: "call_l", name: "list_notes", argsText: "{}" }]);
  });

  it("missing ids are synthesized per step and duplicates renamed", async () => {
    expect((await step("no-id.sse", { stepNo: 3 })).out.calls.map(x => x.id)).toEqual(["call_3_0", "call_3_1"]);
    expect((await step("dup-id.sse")).out.calls.map(x => x.id)).toEqual(["call_dup", "call_dup_1"]);
  });

  it("a renamed duplicate id never collides with an id the server already used", async () => {
    const up = await startFakeUpstream((_b, res) =>
      writeSse(res, [
        c({ tool_calls: ["x", "x_2", "x"].map((id, index) => ({ index, id, type: "function", function: { name: "list_notes", arguments: "{}" } })) }),
        c({}, "tool_calls"),
      ]),
    );
    const ids = (await streamChatStep(opts(up.baseUrl))).calls.map(x => x.id);
    expect(ids).toHaveLength(3);
    expect(new Set(ids).size).toBe(3);
  });

  it("argument text passes through unparsed; length is reported; a call written into content is text", async () => {
    expect((await step("malformed.sse")).out.calls[0]!.argsText).toBe('{"query":');
    const cut = await step("truncated-length.sse");
    expect(cut.out.finishReason).toBe("length");
    expect(cut.out.calls).toHaveLength(1);
    const inText = await step("call-in-content.sse");
    expect(inText.out.calls).toEqual([]);
    expect(inText.out.text).toContain("search_notes");
  });

  it("onActivity counts data lines only: comment and blank lines don't reset the idle timer", async () => {
    const up = await startFakeUpstream((_b, res) => writeFixture(res, "keepalive-comments.sse"));
    let activity = 0;
    const out = await streamChatStep(opts(up.baseUrl, { onActivity: () => activity++ }));
    expect(activity).toBe(3);
    expect(out.text).toBe("a");
  });

  it("unparseable and empty data lines are skipped but count as activity; content null is no text; empty arguments become {}; a stream that ends without [DONE] still returns", async () => {
    const up = await startFakeUpstream((_b, res) => writeFixture(res, "odd-lines.sse"));
    let activity = 0;
    const texts: string[] = [];
    const out = await streamChatStep(opts(up.baseUrl, { onActivity: () => activity++, onText: t => texts.push(t) }));
    expect(out).toEqual({ text: "", calls: [{ id: "call_e", name: "list_notes", argsText: "{}" }], finishReason: "tool_calls", reasoning: null });
    expect(texts).toEqual([]);
    expect(activity).toBe(4);
  });

  it("a null data payload and a null tool-call entry are skipped instead of ending the step", async () => {
    const up = await startFakeUpstream((_b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: null\n\n");
      res.write(`data: ${JSON.stringify(c({ tool_calls: [null, { index: 0, id: "call_z", type: "function", function: { name: "list_notes", arguments: "{}" } }] }))}\n\n`);
      res.end(`data: ${JSON.stringify(c({}, "tool_calls"))}\n\ndata: [DONE]\n\n`);
    });
    let toolCallSignals = 0;
    const out = await streamChatStep(opts(up.baseUrl, { onToolCall: () => toolCallSignals++ }));
    expect(out).toEqual({ text: "", calls: [{ id: "call_z", name: "list_notes", argsText: "{}" }], finishReason: "tool_calls", reasoning: null });
    expect(toolCallSignals).toBe(1);
  });

  it("usage chunks change nothing, and a server that keeps the connection open after [DONE] doesn't hang the step", async () => {
    expect((await step("usage-trailer.sse", { keepOpen: true })).out).toEqual({ text: "ok", calls: [], finishReason: "stop", reasoning: null });
  });

  it("the step closes a connection the server leaves open after [DONE]", async () => {
    let closed!: Promise<void>;
    const up = await startFakeUpstream((_b, res) => {
      closed = new Promise<void>(resolve => res.on("close", () => resolve()));
      writeFixture(res, "usage-trailer.sse", [], { keepOpen: true });
    });
    await streamChatStep(opts(up.baseUrl));
    const timedOut = await Promise.race([closed.then(() => false), new Promise<boolean>(resolve => setTimeout(() => resolve(true), 2_000))]);
    expect(timedOut).toBe(false);
  });
});

describe("streamChatStep errors", () => {
  it("a 302 is UpstreamError and is not followed", async () => {
    let sinkHits = 0;
    const sink = await startFakeUpstream((_b, res) => {
      sinkHits++;
      writeSse(res, [c({ content: "x" })]);
    });
    const up = await startFakeUpstream((_b, res) => {
      res.writeHead(302, { location: `${sink.baseUrl}/chat/completions` });
      res.end();
    });
    await expect(streamChatStep(opts(up.baseUrl))).rejects.toMatchObject({ name: "UpstreamError", status: 302 });
    expect(sinkHits).toBe(0);
  });

  it.each([429, 500, 503, 400])("%i → UpstreamError, one request", async status => {
    const up = await startFakeUpstream((_b, res) => {
      res.writeHead(status);
      res.end("busy");
    });
    await expect(streamChatStep(opts(up.baseUrl))).rejects.toBeInstanceOf(UpstreamError);
    expect(up.requests).toHaveLength(1);
  });

  it("an 8 MiB line is refused", async () => {
    const up = await startFakeUpstream((_b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(`data: ${"z".repeat(8 * 1_048_576)}\n\n`);
    });
    await expect(streamChatStep(opts(up.baseUrl))).rejects.toBeInstanceOf(UpstreamLineTooLongError);
  });

  it("maxBytes is passed to the reader: a response over it is refused, the default 4 MiB would have taken it", async () => {
    const big = `data: ${JSON.stringify(c({ reasoning_content: "r".repeat(100_000) }))}\n\n`;
    const up = await startFakeUpstream((_b, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.end(big + "data: [DONE]\n\n");
    });
    await expect(streamChatStep(opts(up.baseUrl, { maxBytes: 65_536 }))).rejects.toBeInstanceOf(UpstreamResponseTooLargeError);
    expect((await streamChatStep(opts(up.baseUrl))).reasoning?.text).toHaveLength(100_000);
  });

  it("sends authorization only when a key is given", async () => {
    const up = await startFakeUpstream((_b, res) => writeSse(res, [c({ content: "x" }, "stop")]));
    await streamChatStep(opts(up.baseUrl));
    await streamChatStep(opts(up.baseUrl, { apiKey: "sk-test" }));
    expect(up.headers[0]!.authorization).toBeUndefined();
    expect(up.headers[1]!.authorization).toBe("Bearer sk-test");
  });
});
