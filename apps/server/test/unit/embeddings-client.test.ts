import { afterEach, describe, expect, it, vi } from "vitest";
import { EmbeddingError, createOpenAiCompatibleEmbeddingClient, defaultEmbeddingClientFactory } from "../../src/embeddings/client.js";

const provider = { type: "openai_compatible", baseUrl: "http://emb.test/v1", apiKey: "sk-secret", modelId: "m1" };

function stubFetch(res: { status?: number; json?: unknown; text?: string }) {
  const fn = vi.fn().mockResolvedValue({
    ok: (res.status ?? 200) < 400,
    status: res.status ?? 200,
    json: () => Promise.resolve(res.json),
    text: () => Promise.resolve(res.text ?? ""),
  });
  vi.stubGlobal("fetch", fn);
  return fn;
}

afterEach(() => vi.unstubAllGlobals());

describe("openai-compatible embedding client", () => {
  it("posts the model and inputs, sends the key, refuses redirects, and returns vectors in input order", async () => {
    const fn = stubFetch({ json: { data: [{ index: 1, embedding: [0, 1] }, { index: 0, embedding: [1, 0] }] } });
    const out = await createOpenAiCompatibleEmbeddingClient(provider).embed(["a", "b"], new AbortController().signal);
    expect(out).toEqual([[1, 0], [0, 1]]);
    const [url, init] = fn.mock.calls[0]!;
    expect(url).toBe("http://emb.test/v1/embeddings");
    expect(init.redirect).toBe("manual");
    expect(init.headers.authorization).toBe("Bearer sk-secret");
    expect(JSON.parse(init.body)).toMatchObject({ model: "m1", input: ["a", "b"] });
  });

  it("omits authorization when there is no key", async () => {
    const fn = stubFetch({ json: { data: [{ embedding: [1] }] } });
    await createOpenAiCompatibleEmbeddingClient({ ...provider, apiKey: undefined }).embed(["a"], new AbortController().signal);
    expect(fn.mock.calls[0]![1].headers.authorization).toBeUndefined();
  });

  it("a non-2xx status becomes upstream_error carrying the status and body for the log only", async () => {
    stubFetch({ status: 401, text: "bad key" });
    const err = await createOpenAiCompatibleEmbeddingClient(provider).embed(["a"], new AbortController().signal).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(EmbeddingError);
    expect(err).toMatchObject({ code: "upstream_error", status: 401, detail: "bad key" });
    expect((err as Error).message).not.toContain("bad key");
  });

  it.each([
    ["wrong count", { data: [{ embedding: [1] }] }],
    ["duplicate index", { data: [{ index: 0, embedding: [1] }, { index: 0, embedding: [1] }] }],
    ["non-number entries", { data: [{ embedding: ["x"] }, { embedding: [1] }] }],
    ["mixed dimensions", { data: [{ embedding: [1] }, { embedding: [1, 2] }] }],
    ["no data", {}],
  ])("a malformed response (%s) is bad_response", async (_name, json) => {
    stubFetch({ json });
    await expect(createOpenAiCompatibleEmbeddingClient(provider).embed(["a", "b"], new AbortController().signal)).rejects.toMatchObject({ code: "bad_response" });
  });

  it("the default factory refuses anthropic providers", () => {
    expect(() => defaultEmbeddingClientFactory({ ...provider, type: "anthropic" })).toThrow(EmbeddingError);
  });
});
