import type http from "node:http";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import type { AiModelRow } from "../../src/ai/resolve.js";
import type { AiProviderRow } from "../../src/ai/runtime.js";
import { PING_PROMPT, PING_RESULT, PING_TOOL, runToolCheck, TOOL_CHECK_TIMEOUT_MS, toolCheckFingerprint, toolCheckState } from "../../src/ai/chat/tool-check.js";
import { CLOSING_MESSAGE } from "../../src/ai/chat/strings.js";
import { c, callReply, CLOSING_ADDED, recorded, recordedStrings, startFakeUpstream, startReplay, textReply, writeSse } from "./chat-upstream-fake.js";

const check = (baseUrl: string, timeoutMs?: number) => runToolCheck({ baseUrl, model: "m", timeoutMs });
const rec = recordedStrings().check;
const firstBody = { model: "m", stream: true, messages: [{ role: "user", content: rec.user }], tools: rec.tools.map(f => ({ type: "function", function: f })) };
const secondBody = (assistant: unknown, toolCallId: string) => ({
  model: "m",
  stream: true,
  messages: [{ role: "user", content: rec.user }, assistant, { role: "tool", tool_call_id: toolCallId, content: rec.toolResult }, { role: "user", content: rec.closing + CLOSING_ADDED }],
});

describe("runToolCheck", () => {
  it("ping call then text → supported; request 2 echoes the call with content null, has no tools and ends with the closing message", async () => {
    const up = await startFakeUpstream((b, res, n) => writeSse(res, n === 1 ? [c({ reasoning_content: "r" }), ...callReply("ping", {}, "p1")] : textReply("pong")));
    expect(await check(up.baseUrl)).toBe("supported");
    expect(up.requests).toEqual([
      firstBody,
      secondBody({ role: "assistant", content: null, reasoning_content: "r", tool_calls: [{ id: "p1", type: "function", function: { name: "ping", arguments: "{}" } }] }, "p1"),
    ]);
    expect(Object.keys(up.requests[0]!).sort()).toEqual(["messages", "model", "stream", "tools"]);
  });

  it("the check's strings and the ping tool are the recorded ones, verbatim", () => {
    expect(PING_PROMPT).toBe(rec.user);
    expect([PING_TOOL]).toEqual(rec.tools);
    expect(PING_RESULT).toBe(rec.toolResult);
    expect(CLOSING_MESSAGE).toBe(rec.closing + CLOSING_ADDED);
  });

  it("text on request 1 → inconclusive, with no second request", async () => {
    const up = await startFakeUpstream((_b, res) => writeSse(res, textReply("I can't call tools.")));
    expect(await check(up.baseUrl)).toBe("inconclusive");
    expect(up.requests).toEqual([firstBody]);
  });

  it("request 2 that ends with neither text nor a call → inconclusive", async () => {
    const up = await startFakeUpstream((_b, res, n) => writeSse(res, n === 1 ? callReply("ping", {}, "p1") : [c({ content: " \n" }), c({}, "stop")]));
    expect(await check(up.baseUrl)).toBe("inconclusive");
    expect(up.requests).toHaveLength(2);
  });

  it("a call to a tool other than ping on request 1 → unsupported, with no second request", async () => {
    const up = await startFakeUpstream((_b, res) => writeSse(res, callReply("list_notes", {})));
    expect(await check(up.baseUrl)).toBe("unsupported");
    expect(up.requests).toHaveLength(1);
  });

  it("ping plus another tool on request 1 → unsupported, with no second request", async () => { const up = await startFakeUpstream((_b, res) => writeSse(res, [c({ tool_calls: [{ index: 0, id: "a", function: { name: "ping", arguments: "{}" } }, { index: 1, id: "b", function: { name: "list_notes", arguments: "{}" } }] })])); expect(await check(up.baseUrl)).toBe("unsupported"); expect(up.requests).toHaveLength(1); });

  it("400 on request 1 or 2, or tool calls again on request 2 → unsupported", async () => {
    const a = await startFakeUpstream((_b, res) => { res.writeHead(400); res.end(); });
    expect(await check(a.baseUrl)).toBe("unsupported");
    expect(a.requests).toHaveLength(1);
    const b = await startFakeUpstream((_x, res, n) => { if (n === 1) writeSse(res, callReply("ping", {})); else { res.writeHead(400); res.end(); } });
    expect(await check(b.baseUrl)).toBe("unsupported");
    expect(b.requests).toHaveLength(2);
    const d = await startFakeUpstream((_x, res) => writeSse(res, callReply("ping", {})));
    expect(await check(d.baseUrl)).toBe("unsupported");
    expect(d.requests).toHaveLength(2);
  });

  it.each([302, 401, 403, 404, 422, 429, 500])("%i on request 1 is an error, not a result", async status => {
    const up = await startFakeUpstream((_b, res) => { res.writeHead(status); res.end("xyz"); });
    await expect(check(up.baseUrl)).rejects.toMatchObject({ name: "ToolCheckFailed", status, upstreamBody: "xyz" });
  });

  it.each([401, 500])("%i on request 2 is an error, not a result", async status => {
    const up = await startFakeUpstream((_b, res, n) => { if (n === 1) writeSse(res, callReply("ping", {})); else { res.writeHead(status); res.end("x"); } });
    await expect(check(up.baseUrl)).rejects.toMatchObject({ name: "ToolCheckFailed", status });
  });

  it.each([
    ["an error object", (res: http.ServerResponse) => writeSse(res, [{ error: { message: "boom" } }]), JSON.stringify({ error: { message: "boom" } })],
    ["a web page", (res: http.ServerResponse) => { res.writeHead(200, { "content-type": "text/html" }); res.end("<html></html>"); }, undefined],
  ])("a 200 with %s and no chat chunk on request 1 is an error, not a result", async (_what, write, upstreamBody) => {
    const up = await startFakeUpstream((_b, res) => write(res));
    await expect(check(up.baseUrl)).rejects.toMatchObject({ name: "ToolCheckFailed", status: 200, upstreamBody });
    expect(up.requests).toHaveLength(1);
  });

  it("a 200 with an error object on request 2 is an error, not a result", async () => {
    const up = await startFakeUpstream((_b, res, n) => writeSse(res, n === 1 ? callReply("ping", {}) : [{ error: { message: "boom" } }]));
    await expect(check(up.baseUrl)).rejects.toMatchObject({ name: "ToolCheckFailed", status: 200 });
  });

  it("an error object in a chunk that also has a choice with finish reason \"error\" on request 1 is a failure, not a result", async () => {
    const doc = { id: "chunk-1", object: "chat.completion.chunk", created: 1, model: "m", error: { code: 429, message: "Rate limit exceeded" }, choices: [{ index: 0, delta: { content: "" }, finish_reason: "error" }] };
    const up = await startFakeUpstream((_b, res) => writeSse(res, [doc]));
    await expect(check(up.baseUrl)).rejects.toMatchObject({ name: "ToolCheckFailed", status: 200, upstreamBody: JSON.stringify(doc) });
    expect(up.requests).toHaveLength(1);
  });

  it("a server that can't be reached is an error with no status", async () => {
    await expect(check("http://127.0.0.1:1/v1")).rejects.toMatchObject({ name: "ToolCheckFailed", status: undefined });
  });

  it("a server that never answers fails after the timeout given", async () => {
    const up = await startFakeUpstream((_b, res) => { res.writeHead(200, { "content-type": "text/event-stream" }); });
    const started = Date.now();
    await expect(check(up.baseUrl, 200)).rejects.toMatchObject({ name: "ToolCheckFailed", status: undefined });
    expect(Date.now() - started).toBeLessThan(4_000);
  });

  it("with no timeout given, the check runs under a 60-second signal", async () => {
    const spy = vi.spyOn(AbortSignal, "timeout");
    onTestFinished(() => spy.mockRestore());
    const up = await startFakeUpstream((_b, res) => writeSse(res, textReply("no")));
    await check(up.baseUrl);
    expect(spy.mock.calls).toEqual([[60_000]]);
    expect(TOOL_CHECK_TIMEOUT_MS).toBe(60_000);
  });

  it.each(["a-check", "b-check"])("recorded %s → supported; request 2 echoes the recorded call and reasoning", async label => {
    const up = await startReplay(label);
    expect(await check(up.baseUrl)).toBe("supported");
    const step = recorded(label, 1);
    expect(step.calls.map(x => x.name)).toEqual(["ping"]);
    const assistant = {
      role: "assistant",
      content: null,
      ...(step.reasoning ? { [step.reasoning.field]: step.reasoning.text } : {}),
      tool_calls: step.calls.map(x => ({ id: x.id, type: "function", function: { name: x.name, arguments: x.argsText } })),
    };
    expect(up.requests).toEqual([firstBody, secondBody(assistant, step.calls[0]!.id)]);
    expect(recorded(label, 2).text.trim()).not.toBe("");
  });
});

describe("toolCheckFingerprint", () => {
  const key = { v: 1, keyId: "k", iv: "a", tag: "b", ct: "c" } as const;
  const provider = { type: "openai_compatible", baseUrl: "http://127.0.0.1:1/v1", apiKeyEncrypted: key } as Pick<AiProviderRow, "type" | "baseUrl" | "apiKeyEncrypted">;
  const fp = toolCheckFingerprint(provider, { modelId: "m" });

  it("is sha256 of the JSON array [type, base URL, model id, the stored key's JSON or none]", () => {
    expect(fp).toBe("e5bbce304f8db28a824d5c45d590eb5959bb810139f22ea95ebc4325888f0a03");
    expect(toolCheckFingerprint({ ...provider, apiKeyEncrypted: null }, { modelId: "m" })).toBe("e8beeaecf2468622454573d125ec069c28de1fbbf595883d44e1fa13ceb233a5");
  });

  it.each([
    ["type", { type: "anthropic" }],
    ["base URL", { baseUrl: "http://127.0.0.1:2/v1" }],
    ["key (re-entered, even if the same plaintext)", { apiKeyEncrypted: { ...key, iv: "z" } }],
    ["key cleared", { apiKeyEncrypted: null }],
  ])("changes when the %s changes", (_what, patch) => {
    expect(toolCheckFingerprint({ ...provider, ...patch } as typeof provider, { modelId: "m" })).not.toBe(fp);
  });

  it("changes with the model id", () => {
    expect(toolCheckFingerprint(provider, { modelId: "m2" })).not.toBe(fp);
  });

  it("a separator inside a field can't make two settings collide", () => { expect(toolCheckFingerprint({ ...provider, baseUrl: "http://h/v1|x" }, { modelId: "m" })).not.toBe(toolCheckFingerprint({ ...provider, baseUrl: "http://h/v1" }, { modelId: "x|m" })); });
});

describe("toolCheckState", () => {
  const provider = { id: "p1", name: "P", type: "openai_compatible", baseUrl: "http://127.0.0.1:1/v1", apiKeyEncrypted: null, enabled: true, createdAt: new Date("2026-01-01T00:00:00Z") } satisfies AiProviderRow;
  const at = new Date("2026-02-03T04:05:06.789Z");
  const model = (over: Partial<AiModelRow>): AiModelRow => ({
    id: "m1", providerId: "p1", modelId: "m", displayName: "M", purpose: "chat", isDefault: false, enabled: true, createdAt: new Date("2026-01-01T00:00:00Z"),
    toolCheck: null, toolCheckAt: null, toolCheckFingerprint: null, contextTokens: null, ...over,
  });
  const current = "e8beeaecf2468622454573d125ec069c28de1fbbf595883d44e1fa13ceb233a5";

  it("is null when the model was never checked", () => {
    expect(toolCheckState(model({}), provider)).toBeNull();
  });

  it("is fresh when the stored fingerprint matches the provider and model now", () => {
    expect(toolCheckState(model({ toolCheck: "supported", toolCheckAt: at, toolCheckFingerprint: current }), provider)).toEqual({ result: "supported", checkedAt: "2026-02-03T04:05:06.789Z", stale: false });
  });

  it("is stale when the fingerprint differs or the provider is gone", () => {
    expect(toolCheckState(model({ toolCheck: "unsupported", toolCheckAt: at, toolCheckFingerprint: "0".repeat(64) }), provider)).toEqual({ result: "unsupported", checkedAt: "2026-02-03T04:05:06.789Z", stale: true });
    expect(toolCheckState(model({ toolCheck: "supported", toolCheckAt: at, toolCheckFingerprint: current }), undefined)).toMatchObject({ stale: true });
  });
});
