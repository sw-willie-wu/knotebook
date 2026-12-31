import { readdirSync, readFileSync, statSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { buildChatRequestBody, streamChatStep, UpstreamError, UpstreamLineTooLongError, UpstreamResponseTooLargeError, type ChatStepOpts } from "../../src/ai/upstream.js";
import { CLOSING_MESSAGE } from "../../src/ai/chat/strings.js";
import { c, CLOSING_ADDED, recordedStrings, startFakeUpstream, writeFixture, writeRecorded, writeSse } from "./chat-upstream-fake.js";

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

  it("noCalls adds tool_choice after everything else, so what comes before stays the same, and only when there are tools", () => {
    const o = { model: "m", messages: [{ role: "user" as const, content: "q" }], tools: [{ name: "t", description: "d", parameters: {} }] };
    expect(buildChatRequestBody({ ...o, noCalls: true })).toBe(`${buildChatRequestBody(o).slice(0, -1)},"tool_choice":"none"}`);
    expect(buildChatRequestBody({ ...o, tools: [], noCalls: true })).toBe(buildChatRequestBody({ ...o, tools: [] }));
  });

  it("sends only name, description and parameters of each tool, and no tools key for an empty list", () => {
    const tool = { name: "t", description: "d", parameters: { type: "object" }, run: () => undefined, extra: 1 };
    const body = JSON.parse(buildChatRequestBody({ model: "m", messages: [], tools: [tool] }));
    expect(body.tools).toEqual([{ type: "function", function: { name: "t", description: "d", parameters: { type: "object" } } }]);
    expect(Object.keys(JSON.parse(buildChatRequestBody({ model: "m", messages: [], tools: [] })))).not.toContain("tools");
  });
});

describe("the request's size as the server counts it", () => {
  const ask = async (...events: unknown[]) => {
    const up = await startFakeUpstream((_b, res) => writeSse(res, events));
    return streamChatStep(opts(up.baseUrl));
  };
  const usage = (prompt_tokens: unknown) => ({ prompt_tokens, completion_tokens: 5 });

  it("asks for it only when told to, and otherwise sends the same bytes as before", () => {
    const o = { model: "m", messages: [{ role: "user" as const, content: "q" }] };
    const plain = '{"model":"m","stream":true,"messages":[{"role":"user","content":"q"}]}';
    expect(buildChatRequestBody(o)).toBe(plain);
    expect(buildChatRequestBody({ ...o, includeUsage: false })).toBe(plain);
    expect(JSON.parse(buildChatRequestBody({ ...o, includeUsage: true }))).toEqual({ ...JSON.parse(plain), stream_options: { include_usage: true } });
  });

  it("is read from a last chunk with no choices, or without the key", async () => {
    expect((await ask(c({ content: "a" }), c({}, "stop"), { choices: [], usage: usage(120) })).promptTokens).toBe(120);
    expect(await ask(c({ content: "a" }), c({}, "stop"), { usage: usage(121) })).toMatchObject({ text: "a", finishReason: "stop", promptTokens: 121 });
  });

  it("in every chunk: the last one counts", async () => {
    expect(await ask({ ...c({ content: "a" }), usage: usage(1) }, { ...c({ content: "b" }), usage: usage(90) }, { ...c({}, "stop"), usage: null })).toMatchObject({ text: "ab", promptTokens: 90 });
  });

  it.each([-1, 1.5, "120", null, {}, 1e300])("%j is no number of tokens, and the answer is kept", async bad => {
    expect(await ask(c({ content: "a" }), { choices: [], usage: usage(bad) })).toMatchObject({ text: "a", promptTokens: null });
  });

  it.each(["x", 7, [], true])("a usage of %j is ignored", async bad => {
    expect(await ask(c({ content: "a" }), { choices: [], usage: bad })).toMatchObject({ text: "a", promptTokens: null });
  });
});

describe("streamChatStep tolerance fixtures", () => {
  it("plain text", async () => {
    const { out, texts } = await step("plain.sse");
    expect(out).toEqual({ text: "Hello, world", calls: [], finishReason: "stop", reasoning: null, promptTokens: null });
    expect(texts.join("")).toBe("Hello, world");
  });

  it("one tool call accumulated by index; onToolCall fires once", async () => {
    const { out, toolCallSignals } = await step("one-tool.sse");
    expect(out.calls).toEqual([{ id: "call_a", name: "search_notes", argsText: '{"query":"rain"}' }]);
    expect(toolCallSignals).toBe(1);
  });

  it("onToolCall gives each call's name as soon as it is known, null for a call that starts without one, before that piece's onNoText", async () => {
    const piece = (index: number, fn: Record<string, unknown>, id?: string) => c({ tool_calls: [{ index, ...(id ? { id } : {}), function: fn }] });
    const up = await startFakeUpstream((_b, res) =>
      writeSse(res, [piece(0, { arguments: "" }, "a"), piece(0, { name: "list_notes" }), piece(0, { arguments: "{}" }), piece(1, { name: "create_note", arguments: "{}" }, "b"), c({}, "tool_calls")]));
    const seen: unknown[] = [];
    await streamChatStep(opts(up.baseUrl, { onToolCall: name => seen.push(name), onNoText: working => seen.push(working) }));
    expect(seen).toEqual([null, true, "list_notes", true, true, "create_note", true, false]);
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
    expect(out).toEqual({ text: "", calls: [{ id: "call_e", name: "list_notes", argsText: "{}" }], finishReason: "tool_calls", reasoning: null, promptTokens: null });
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
    expect(out).toEqual({ text: "", calls: [{ id: "call_z", name: "list_notes", argsText: "{}" }], finishReason: "tool_calls", reasoning: null, promptTokens: null });
    expect(toolCallSignals).toBe(1);
  });

  it("usage chunks change only the size of the request, and a server that keeps the connection open after [DONE] doesn't hang the step", async () => {
    expect((await step("usage-trailer.sse", { keepOpen: true })).out).toEqual({ text: "ok", calls: [], finishReason: "stop", reasoning: null, promptTokens: 10 });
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

async function recorded(label: string, n = 1) {
  const up = await startFakeUpstream((_b, res) => writeRecorded(res, label, n));
  let activity = 0;
  const texts: string[] = [];
  const out = await streamChatStep(opts(up.baseUrl, { onActivity: () => activity++, onText: t => texts.push(t) }));
  return { out, activity, texts };
}

const recordedContent = (label: string, n = 1) =>
  readFileSync(new URL(`./__fixtures__/chat-recorded/${label}.${String(n).padStart(2, "0")}.sse`, import.meta.url), "utf8")
    .split("\n")
    .filter(l => l.startsWith("data: {"))
    .map(l => (JSON.parse(l.slice(6)) as { choices?: Array<{ delta?: { content?: unknown } }> }).choices?.[0]?.delta?.content)
    .filter((s): s is string => typeof s === "string")
    .join("");

const ERR = '{"error":{"message":"rate limited","type":"rate_limit_error","code":"429"}}';

describe("an error object inside a 200 stream", () => {
  async function failing(file: string) {
    const up = await startFakeUpstream((_b, res) => writeFixture(res, file));
    const texts: string[] = [];
    let toolCallSignals = 0;
    const err = await streamChatStep(opts(up.baseUrl, { onText: t => texts.push(t), onToolCall: () => toolCallSignals++ })).then(() => null, (e: unknown) => e);
    return { err, texts, toolCallSignals };
  }

  it("as the first line → UpstreamError, status 200, the line's JSON as the body; nothing was streamed", async () => {
    const { err, texts, toolCallSignals } = await failing("error-first.sse");
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ status: 200, upstreamBody: ERR });
    expect([texts, toolCallSignals]).toEqual([[], 0]);
  });

  it("a 3,000-character error line is carried cut to 2,048 characters plus the marker, like an HTTP error body", async () => {
    const line = JSON.stringify({ error: { message: "x".repeat(3_000) } });
    const up = await startFakeUpstream((_b, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); res.end(`data: ${line}\n\n`); });
    const err = await streamChatStep(opts(up.baseUrl)).then(() => null, (e: unknown) => e);
    expect(err).toBeInstanceOf(UpstreamError);
    expect((err as UpstreamError).upstreamBody).toBe(line.slice(0, 2_048) + "...(truncated)");
    expect((err as UpstreamError).upstreamBody).not.toContain(line.slice(2_048));
  });

  it("after some text → the same error; the text had been streamed", async () => {
    const { err, texts } = await failing("error-after-text.sse");
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ status: 200, upstreamBody: ERR });
    expect(texts).toEqual(["partial"]);
  });

  it("after a tool call → the same error; the call had been signalled once", async () => {
    const { err, toolCallSignals } = await failing("error-after-call.sse");
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ status: 200, upstreamBody: ERR });
    expect(toolCallSignals).toBe(1);
  });

  it("a chunk with choices and an error set to null is a normal chunk", async () => {
    const { out } = await step("choices-with-null-error.sse");
    expect(out).toEqual({ text: "ok", calls: [], finishReason: "stop", reasoning: null, promptTokens: null });
  });

  it("a line whose error is null and that has no choices is skipped like any chunk without a choice", async () => {
    const up = await startFakeUpstream((_b, res) => writeSse(res, [{ error: null }, c({ content: "ok" }, "stop")]));
    expect(await streamChatStep(opts(up.baseUrl))).toEqual({ text: "ok", calls: [], finishReason: "stop", reasoning: null, promptTokens: null });
  });

  it("an error object next to empty choices is an error", async () => {
    const line = { choices: [], error: { message: "rate limited" } };
    const up = await startFakeUpstream((_b, res) => writeSse(res, [line]));
    await expect(streamChatStep(opts(up.baseUrl))).rejects.toMatchObject({ name: "UpstreamError", status: 200, upstreamBody: JSON.stringify(line) });
  });

  it.each([["a string", "boom"], ["false", false], ["an empty string", ""]])("an error that is %s is still an error, since only null is ordinary", async (_what, error) => {
    const line = { error };
    const up = await startFakeUpstream((_b, res) => writeSse(res, [line]));
    await expect(streamChatStep(opts(up.baseUrl))).rejects.toMatchObject({ name: "UpstreamError", status: 200, upstreamBody: JSON.stringify(line) });
  });

  it("an error object in a chunk that also has a choice with finish reason \"error\" (a documented gateway behaviour) is an error; that finish reason is never returned", async () => {
    const { err, texts } = await failing("error-in-chunk.sse");
    expect(err).toBeInstanceOf(UpstreamError);
    expect(err).toMatchObject({ status: 200, upstreamBody: '{"id":"chunk-1","object":"chat.completion.chunk","created":1,"model":"m","error":{"code":429,"message":"Rate limit exceeded"},"choices":[{"index":0,"delta":{"content":""},"finish_reason":"error"}]}' });
    expect(texts).toEqual(["partial"]);
  });

  it("JSON that isn't an object is still skipped", async () => {
    const up = await startFakeUpstream((_b, res) => writeSse(res, [5, "x", null, c({ content: "ok" }, "stop")]));
    expect(await streamChatStep(opts(up.baseUrl))).toEqual({ text: "ok", calls: [], finishReason: "stop", reasoning: null, promptTokens: null });
  });
});

describe("recorded responses (models A and B, one server)", () => {
  it.each(["a-check", "b-check"])("%s: reasoning arrives in both fields with the same text; read once, echoed as reasoning_content, never sent as text", async label => {
    const { out, texts } = await recorded(label);
    const lines = readFileSync(new URL(`./__fixtures__/chat-recorded/${label}.01.sse`, import.meta.url), "utf8").split("\n").filter(l => l.startsWith("data: {"));
    const once = lines.map(l => (JSON.parse(l.slice(6)) as { choices?: Array<{ delta?: { reasoning_content?: unknown } }> }).choices?.[0]?.delta?.reasoning_content).filter((s): s is string => typeof s === "string").join("");
    expect(out.reasoning).toEqual({ field: "reasoning_content", text: once });
    expect(texts).toEqual([]);
    expect(out.calls.map(x => x.name)).toEqual(["ping"]);
  });

  it("model B's 9-character call id is kept as sent", async () => {
    expect((await recorded("b-check")).out.calls[0]!.id).toHaveLength(9);
  });

  it("model B: one chunk carrying two argument fragments for the same index joins them in order", async () => {
    const { out } = await recorded("b-c1-none-02");
    expect(out.calls).toHaveLength(1);
    expect(() => JSON.parse(out.calls[0]!.argsText)).not.toThrow();
  });

  it.each([["a-cap12-b5-10", 1], ["a-resend", 3]] as const)("%s #%i: a tools-allowed step with no text and no call (model A)", async (label, n) => {
    const { out } = await recorded(label, n);
    expect(out).toMatchObject({ finishReason: "stop", calls: [] });
    expect(out.text.trim()).toBe("");
  });

  it("model A: one call reads five sections of one note through section_ids", async () => {
    const { out } = await recorded("a-m-b5-02");
    expect(out.calls.map(x => x.name)).toEqual(["read_note_section"]);
    expect(JSON.parse(out.calls[0]!.argsText).section_ids).toHaveLength(5);
  });

  it("model B: five parallel calls, each with several section_ids", async () => {
    const { out } = await recorded("b-m-b5-02");
    expect(out.calls).toHaveLength(5);
    for (const call of out.calls) expect(JSON.parse(call.argsText).section_ids.length).toBeGreaterThan(1);
  });

  it("model B: eight parallel calls in one response, with distinct ids and 5, 6, 4, 3, 5, 2, 2, 2 section_ids", async () => {
    const { out } = await recorded("b-budget-exhausted", 2);
    expect(out.calls).toHaveLength(8);
    expect(new Set(out.calls.map(x => x.id)).size).toBe(8);
    expect(out.calls.map(x => JSON.parse(x.argsText).section_ids.length)).toEqual([5, 6, 4, 3, 5, 2, 2, 2]);
  });

  it("model B: text and then five calls in one response; both come through", async () => {
    const { out, texts } = await recorded("b-reads-used", 1);
    expect(out.text).toBe(recordedContent("b-reads-used"));
    expect(texts.join("")).toBe(out.text);
    expect(out.calls.map(x => x.name)).toEqual(Array(5).fill("read_note_outline"));
  });

  it("length with no call on a tools-allowed step: text kept (model A), or no text at all (model B)", async () => {
    const a = (await recorded("a-b5-24")).out;
    expect(a).toMatchObject({ finishReason: "length", calls: [] });
    expect(a.text).toBe(recordedContent("a-b5-24"));
    expect((await recorded("b-cap8-zh5-03")).out).toMatchObject({ finishReason: "length", calls: [], text: "" });
  });

  it("model B: length cuts the 12th of 12 parallel calls; the first 11 parse", async () => {
    const { out } = await recorded("b-cap8-b8-02");
    expect(out.finishReason).toBe("length");
    expect(out.calls).toHaveLength(12);
    const parses = out.calls.map(x => { try { JSON.parse(x.argsText); return true; } catch { return false; } });
    expect(parses).toEqual([...Array(11).fill(true), false]);
  });

  it("model B's closing step cut by length keeps the text written so far", async () => {
    const { out } = await recorded("b-closing-length");
    expect(out).toMatchObject({ finishReason: "length", calls: [] });
    expect(out.text).toBe(recordedContent("b-closing-length"));
  });

  it("model B's closing step that stops with only reasoning, no finish_reason and no [DONE], returns with no text", async () => {
    const { out } = await recorded("b-closing-unfinished");
    expect(out).toMatchObject({ finishReason: null, calls: [], text: "" });
    expect(out.reasoning).not.toBeNull();
  });

  it("tool names with a stray channel marker or suffix come through unchanged (model A)", async () => {
    expect((await recorded("a-c1-none-07")).out.calls[0]!.name).toBe("list_notes<|channel|>commentary");
    expect((await recorded("a-cap16-b8-05")).out.calls[0]!.name).toBe("read_note_section.json");
  });

  it.each(["a-cap8-b8-01", "a-cap16-b5-01"])("%s: an argument the schema doesn't have arrives as sent", async label => {
    const call = (await recorded(label)).out.calls.find(x => x.name === "read_note_outline")!;
    expect(JSON.parse(call.argsText)).toHaveProperty("limit");
  });

  it("a tool call on a step sent without tools still comes back as a call (model A)", async () => {
    const up = await startFakeUpstream((_b, res) => writeRecorded(res, "a-d-08", 1));
    const out = await streamChatStep(opts(up.baseUrl, { body: buildChatRequestBody({ model: "m", messages: [{ role: "user", content: "q" }] }) }));
    expect(out.calls.map(x => x.name)).toEqual(["read_note_section"]);
  });

  it("a 400 before streaming on context overflow is UpstreamError(400) (model A)", async () => {
    await expect(recorded("a-ctx350")).rejects.toMatchObject({ status: 400 });
  });

  it("onActivity fires once per data line, usage chunks and [DONE] included", async () => {
    const lines = readFileSync(new URL("./__fixtures__/chat-recorded/a-check.01.sse", import.meta.url), "utf8").split("\n").filter(l => l.startsWith("data:")).length;
    expect((await recorded("a-check")).activity).toBe(lines);
  });

  it("the capability check's closing request carried the server's closing message", () => {
    expect(recordedStrings().check.closing + CLOSING_ADDED).toBe(CLOSING_MESSAGE);
  });

  it("the recorded fixtures stay within 290,000 bytes", () => {
    const dir = new URL("./__fixtures__/chat-recorded/", import.meta.url);
    expect(readdirSync(dir).reduce((n, f) => n + statSync(new URL(f, dir)).size, 0)).toBeLessThanOrEqual(290_000);
  });
});
