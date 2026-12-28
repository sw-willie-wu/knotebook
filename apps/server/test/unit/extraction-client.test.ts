import net, { type AddressInfo } from "node:net";
import { Readable } from "node:stream";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { createExtractorClient, responseByteCap, type ExtractRequest } from "../../src/extraction/client.js";
import type { ExtractorHealth } from "../../src/extraction/contract.js";
import { loadExample, startFakeExtractor, type FakeExtractor } from "../helpers/fake-extractor.js";

const MiB = 1024 * 1024;

type CountingBody = Readable & { readonly pulled: number };

function body(size: number): CountingBody {
  const chunk = 64 * 1024;
  let pulled = 0;
  const stream = Readable.from((function* () {
    for (let sent = 0; sent < size; sent += chunk) {
      const piece = Buffer.alloc(Math.min(chunk, size - sent), 0x61);
      pulled += piece.length;
      yield piece;
    }
  })());
  return Object.defineProperty(stream, "pulled", { get: () => pulled }) as CountingBody;
}

function request(size = 1024, over: Partial<Omit<ExtractRequest, "body">> = {}): ExtractRequest & { body: CountingBody } {
  return {
    body: body(size), size, mime: "application/pdf", ocr: "auto",
    maxPages: 1000, maxChars: 1_048_576, timeoutMs: 120_000, signal: new AbortController().signal, ...over,
  };
}

async function closedPort(): Promise<number> {
  const s = net.createServer();
  await new Promise<void>(r => s.listen(0, "127.0.0.1", () => r()));
  const { port } = s.address() as AddressInfo;
  await new Promise<void>(r => s.close(() => r()));
  return port;
}

let fake: FakeExtractor;
const client = () => createExtractorClient({ url: fake.url, secret: fake.secret });
const extracts = () => fake.requests.filter(r => r.path === "/v1/extract");

beforeEach(async () => { fake = await startFakeExtractor(); });
afterEach(async () => { await fake.close(); });

describe("extract: classification", () => {
  it("200 with a valid body -> ok, and the body stream is closed by the time it resolves", async () => {
    const req = request(MiB);
    const out = await client().extract(req);
    expect(out).toEqual({ kind: "ok", body: loadExample("extract.done") });
    expect(req.body.closed).toBe(true);
  });

  it("sends the headers and query the sidecar expects, Content-Length equals the file size", async () => {
    const size = 3 * MiB + 17;
    await client().extract(request(size, { mime: "text/plain; charset=utf-8", ocr: "off", maxPages: 7, maxChars: 65_536, timeoutMs: 30_000 }));
    const [r] = extracts();
    expect(r!.headers.authorization).toBe(`Bearer ${fake.secret}`);
    expect(r!.headers["content-type"]).toBe("application/octet-stream");
    expect(r!.headers["x-knotebook-mime"]).toBe("text/plain; charset=utf-8");
    expect(r!.headers["content-length"]).toBe(String(size));
    expect(r!.headers["transfer-encoding"]).toBeUndefined();
    expect(r!.bodyBytes).toBe(size);
    expect(Object.fromEntries(r!.query)).toEqual({ ocr: "off", max_pages: "7", max_chars: "65536", timeout_ms: "30000" });
  });

  it("`from_page` is sent only when a page is given", async () => {
    await client().extract(request(10, { fromPage: 42 }));
    await client().extract(request(10));
    expect(extracts().map(r => r.query.get("from_page"))).toEqual(["42", null]);
  });

  it.each([413, 415, 422] as const)("%i with tool -> final with the code and tool", async status => {
    const example = loadExample(`error.${status}`) as { tool: unknown; error: { code: string } };
    fake.enqueue({ json: { status, body: example } });
    expect(await client().extract(request())).toEqual({ kind: "final", status, code: example.error.code, tool: example.tool });
  });

  it("422 without tool -> bad_response", async () => {
    fake.enqueue({ json: { status: 422, body: { schema_version: 1, error: { code: "unreadable", message: "m" } } } });
    expect(await client().extract(request())).toEqual({ kind: "fault", reason: "bad_response" });
  });

  it("200 that fails the schema -> bad_response", async () => {
    fake.enqueue({ json: { status: 200, body: { ...(loadExample("extract.done") as object), status: "maybe" } } });
    expect(await client().extract(request())).toEqual({ kind: "fault", reason: "bad_response" });
  });

  it.each([
    [503, { kind: "busy" }],
    [401, { kind: "unauthorized" }],
    [400, { kind: "bad_request" }],
    [500, { kind: "fault", reason: "internal" }],
    [404, { kind: "fault", reason: "unexpected_status" }],
    [502, { kind: "fault", reason: "unexpected_status" }],
  ])("%i -> %o", async (status, expected) => {
    fake.enqueue({ json: { status, body: loadExample(`error.${status === 404 || status === 502 ? 500 : status}`) } });
    expect(await client().extract(request())).toEqual(expected);
  });

  it("a wrong secret -> unauthorized", async () => {
    const out = await createExtractorClient({ url: fake.url, secret: "x".repeat(32) }).extract(request());
    expect(out).toEqual({ kind: "unauthorized" });
  });

  it("nothing listening on the port -> not_sent, body stream closed", async () => {
    const url = new URL(`http://127.0.0.1:${await closedPort()}`);
    const req = request();
    expect(await createExtractorClient({ url, secret: fake.secret }).extract(req)).toEqual({ kind: "not_sent" });
    expect(req.body.closed).toBe(true);
  });

  it("a request Node refuses to build (secret not valid in a header) resolves to bad_request, never rejects", async () => {
    const c = createExtractorClient({ url: fake.url, secret: "密".repeat(32) });
    const req = request();
    await expect(c.extract(req)).resolves.toEqual({ kind: "bad_request" });
    expect(req.body.destroyed).toBe(true);
    await expect(c.health()).resolves.toEqual({ kind: "incompatible" });
    expect(fake.requests).toHaveLength(0);
  });

  it("connection dropped after the body was sent, before any status -> disconnected", async () => {
    fake.enqueue({ destroyAfterBody: true });
    expect(await client().extract(request(MiB))).toEqual({ kind: "fault", reason: "disconnected" });
  });

  it("connection dropped before the body was read -> disconnected", async () => {
    fake.enqueue({ destroyBeforeResponse: true });
    expect(await client().extract(request(10 * MiB))).toEqual({ kind: "fault", reason: "disconnected" });
  });

  it.each([200, 422])("%i whose body breaks off half way -> disconnected", async status => {
    fake.enqueue({ partialBody: { status, bytes: 10 } });
    expect(await client().extract(request())).toEqual({ kind: "fault", reason: "disconnected" });
  });

  it("401 sent after reading a 10 MiB body -> unauthorized", async () => {
    fake.enqueue({ json: { status: 401, body: loadExample("error.401") } });
    expect(await client().extract(request(10 * MiB))).toEqual({ kind: "unauthorized" });
    expect(extracts()[0]!.bodyBytes).toBe(10 * MiB);
  });

  it("malformed JSON -> bad_response", async () => {
    fake.enqueue({ rawBody: "{\"schema_version\": 1, ", status: 200 });
    expect(await client().extract(request())).toEqual({ kind: "fault", reason: "bad_response" });
  });

  it("a response larger than responseByteCap -> bad_response without reading all of it", async () => {
    const maxChars = 1;
    const huge = 64 * MiB;
    expect(responseByteCap(maxChars)).toBeLessThan(huge / 8);
    fake.enqueue({ hugeBody: huge });
    expect(await client().extract(request(1024, { maxChars }))).toEqual({ kind: "fault", reason: "bad_response" });
    await new Promise(r => setTimeout(r, 50));
    expect(extracts()[0]!.responseBytesSent).toBeLessThan(huge);
  });

  it("a chunked response (no Content-Length) larger than responseByteCap -> bad_response, reading stops at the cap", async () => {
    const maxChars = 1;
    const huge = 64 * MiB;
    fake.enqueue({ hugeBody: huge, chunked: true });
    expect(await client().extract(request(1024, { maxChars }))).toEqual({ kind: "fault", reason: "bad_response" });
    await new Promise(r => setTimeout(r, 100));
    const [r] = extracts();
    expect(r!.responseBytesSent).toBeGreaterThan(responseByteCap(maxChars));
    expect(r!.responseBytesSent).toBeLessThan(huge);
  });

  it("no answer within timeoutMs + grace -> timeout", async () => {
    fake.enqueue({ hang: true });
    const c = createExtractorClient({ url: fake.url, secret: fake.secret }, { graceMs: 50 });
    const started = Date.now();
    expect(await c.extract(request(1024, { timeoutMs: 100 }))).toEqual({ kind: "fault", reason: "timeout" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(140);
  });

  it("a larger file is waited for longer: 1 s more for every 10 MiB", async () => {
    fake.enqueue({ hang: true });
    const c = createExtractorClient({ url: fake.url, secret: fake.secret }, { graceMs: 50 });
    const started = Date.now();
    expect(await c.extract(request(5 * MiB, { timeoutMs: 100 }))).toEqual({ kind: "fault", reason: "timeout" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(640);
  });

  it("the caller's signal -> aborted", async () => {
    fake.enqueue({ hang: true });
    const ac = new AbortController();
    setTimeout(() => ac.abort(), 50);
    expect(await client().extract(request(1024, { signal: ac.signal }))).toEqual({ kind: "aborted" });
  });

  it("a signal aborted before the call -> aborted, nothing sent, the body stream is released", async () => {
    const ac = new AbortController();
    ac.abort();
    const req = request(1024, { signal: ac.signal });
    expect(await client().extract(req)).toEqual({ kind: "aborted" });
    expect(req.body.destroyed).toBe(true);
    expect(extracts()).toHaveLength(0);
  });

  it("responseByteCap is 4 x maxChars + 1 KiB x 5 000 + 1 MiB", () => {
    expect(responseByteCap(1_048_576)).toBe(4 * 1_048_576 + 1024 * 5000 + 1024 * 1024);
  });
});

describe("extract: an answer that arrives while the request body is still being written", () => {
  // The status decides these; the upload failing afterwards (the sidecar closes the connection) must not turn them
  // into a disconnect, which would count an attempt against the file.
  const RUNS = 20;
  it.each([
    [401, "error.401", { kind: "unauthorized" }],
    [503, "error.503", { kind: "busy" }],
    [413, "error.413", { kind: "final", status: 413, code: "too_large", tool: (loadExample("error.413") as { tool: unknown }).tool }],
  ])("%i without draining a 10 MiB body -> classified by status, %#", async (status, example, expected) => {
    for (let i = 0; i < RUNS; i++) {
      fake.enqueue({ respondEarlyWithoutDrain: { status, body: loadExample(example) } });
      const req = request(10 * MiB);
      const out = await client().extract(req);
      expect(out, `run ${i}`).toEqual(expected);
      expect(req.body.pulled, `run ${i}: the upload was still in flight`).toBeLessThan(10 * MiB);
      expect(req.body.closed, `run ${i}: body stream closed`).toBe(true);
    }
    expect(extracts()).toHaveLength(RUNS);
  }, 60_000);
});

describe("health", () => {
  it("ok", async () => {
    expect(await client().health()).toEqual({ kind: "ok", health: loadExample("health.standard") });
  });

  it("the ocr flavor passes too", async () => {
    fake.health = loadExample("health.ocr") as ExtractorHealth;
    expect(await client().health()).toEqual({ kind: "ok", health: loadExample("health.ocr") });
  });

  it("spec_versions without 1 -> incompatible", async () => {
    fake.health = { ...fake.health, spec_versions: [2] };
    expect(await client().health()).toEqual({ kind: "incompatible" });
  });

  it("a malformed body -> incompatible", async () => {
    fake.health = { ...fake.health, tool: { name: "knotebook-extractor" } } as unknown as ExtractorHealth;
    expect(await client().health()).toEqual({ kind: "incompatible" });
  });

  it("a wrong secret -> unauthorized", async () => {
    expect(await createExtractorClient({ url: fake.url, secret: "x".repeat(32) }).health()).toEqual({ kind: "unauthorized" });
  });

  it("nothing listening -> unreachable", async () => {
    const url = new URL(`http://127.0.0.1:${await closedPort()}`);
    expect(await createExtractorClient({ url, secret: fake.secret }).health()).toEqual({ kind: "unreachable" });
  });

  it("sends the bearer token", async () => {
    await client().health();
    const r = fake.requests.find(x => x.path === "/v1/health");
    expect(r!.headers.authorization).toBe(`Bearer ${fake.secret}`);
  });
});
