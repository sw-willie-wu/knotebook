import http from "node:http";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { lookupContextSize } from "../../src/ai/context-size.js";

interface Seen {
  method: string;
  path: string;
  authorization: string | undefined;
  body: string;
}

type Answer = unknown | ((res: http.ServerResponse) => void);

/** Answers each path with the given JSON, or lets a function write the response; any other path is a 404. */
async function server(routes: Record<string, Answer>): Promise<{ origin: string; seen: Seen[] }> {
  const seen: Seen[] = [];
  const srv = http.createServer((req, res) => {
    let body = "";
    req.on("data", chunk => (body += String(chunk)));
    req.on("end", () => {
      seen.push({ method: req.method!, path: req.url!, authorization: req.headers.authorization, body });
      const answer = routes[req.url!];
      if (typeof answer === "function") return void answer(res);
      res.writeHead(answer === undefined ? 404 : 200, { "content-type": "application/json" });
      res.end(JSON.stringify(answer ?? { error: "not found" }));
    });
  });
  await new Promise<void>(resolve => srv.listen(0, "127.0.0.1", resolve));
  onTestFinished(async () => {
    srv.closeAllConnections();
    await new Promise<void>(resolve => srv.close(() => resolve()));
  });
  return { origin: `http://127.0.0.1:${(srv.address() as { port: number }).port}`, seen };
}

const MODEL = "team/model:120b";
const PS = { models: [{ name: MODEL, model: MODEL, context_length: 65_536 }] };
const SHOW = { parameters: 'stop "x"\nnum_ctx                        32768\n', model_info: { "general.architecture": "m", "m.context_length": 131_072 } };
const SHOW_INFO_ONLY = { model_info: { "m.context_length": 131_072 } };
const LIST = { data: [{ id: "other", max_model_len: 1 }, { id: MODEL, max_model_len: 262_144 }] };

const look = (baseUrl: string, more: { apiKey?: string; model?: string; timeoutMs?: number } = {}) => lookupContextSize({ baseUrl, model: MODEL, ...more });

describe("lookupContextSize", () => {
  it("takes the loaded size from /api/ps first", async () => {
    const s = await server({ "/api/ps": PS, "/api/show": SHOW, "/v1/models": LIST });
    expect((await look(`${s.origin}/v1`, { apiKey: "sk-alice" })).result).toEqual({ contextTokens: 65_536, certain: true });
    expect(s.seen).toHaveLength(3);
    expect(s.seen).toContainEqual({ method: "GET", path: "/api/ps", authorization: "Bearer sk-alice", body: "" });
  });

  it("matches an untagged model name to the :latest entry, and skips other models", async () => {
    const s = await server({ "/api/ps": { models: [{ name: "other:latest", context_length: 1 }, { name: "bob:latest", context_length: 20_000 }] } });
    expect((await look(`${s.origin}/v1`, { model: "bob" })).result).toEqual({ contextTokens: 20_000, certain: true });
  });

  it("then num_ctx from /api/show, sent the model name as it is", async () => {
    const s = await server({ "/api/ps": { models: [] }, "/api/show": SHOW, "/v1/models": LIST });
    expect((await look(`${s.origin}/v1`)).result).toEqual({ contextTokens: 32_768, certain: true });
    expect(s.seen.find(r => r.path === "/api/show")).toMatchObject({ method: "POST", body: JSON.stringify({ model: MODEL }), authorization: undefined });
  });

  it.each(["max_model_len", "context_length", "context_window"])("then %s from the model list", async field => {
    const s = await server({ "/api/show": SHOW_INFO_ONLY, "/v1/models": { data: [{ id: MODEL, [field]: 40_000 }] } });
    expect((await look(`${s.origin}/v1`)).result).toEqual({ contextTokens: 40_000, certain: true });
  });

  it("last, the model's own maximum from /api/show, marked uncertain", async () => {
    const s = await server({ "/api/show": SHOW_INFO_ONLY, "/v1/models": { data: [{ id: MODEL }] } });
    expect((await look(`${s.origin}/v1`)).result).toEqual({ contextTokens: 131_072, certain: false });
  });

  it("passes over values that aren't positive integers", async () => {
    const s = await server({
      "/api/ps": { models: [{ name: MODEL, context_length: 0 }] },
      "/api/show": { parameters: "num_ctx 0", model_info: { "m.context_length": -1 } },
      "/v1/models": { data: [{ id: MODEL, max_model_len: "8192", context_length: 1.5, context_window: 50_000 }] },
    });
    expect((await look(`${s.origin}/v1`)).result).toEqual({ contextTokens: 50_000, certain: true });
  });

  it.each([
    ["", ["/api/ps", "/api/show", "/models"]],
    ["/proxy/v1/", ["/proxy/api/ps", "/proxy/api/show", "/proxy/v1//models"]],
    ["/v1beta", ["/v1beta/api/ps", "/v1beta/api/show", "/v1beta/models"]],
  ])("base path %j: only a trailing /v1 is dropped for the server's own API", async (path, expected) => {
    const s = await server({});
    const out = await look(`${s.origin}${path}`);
    expect(out).toMatchObject({ reachable: true, result: { contextTokens: null, certain: false } });
    expect(s.seen.map(r => r.path).sort()).toEqual([...expected].sort());
  });

  it("a host named v1 is still the host that is asked", async () => {
    const asked: string[] = [];
    vi.stubGlobal("fetch", (url: string) => {
      asked.push(url);
      return Promise.reject(new TypeError("fetch failed"));
    });
    onTestFinished(() => void vi.unstubAllGlobals());
    await look("http://v1");
    expect(asked.map(url => new URL(url).host)).toEqual(["v1", "v1", "v1"]);
  });

  it("doesn't follow a redirect, so the key stays with the base URL's host", async () => {
    const other = await server({ "/api/ps": PS, "/api/show": SHOW, "/v1/models": LIST });
    const redirect = (res: http.ServerResponse): void => void res.writeHead(302, { location: `${other.origin}/api/ps` }).end();
    const s = await server({ "/api/ps": redirect, "/api/show": redirect, "/v1/models": redirect });
    const out = await look(`${s.origin}/v1`, { apiKey: "sk-alice" });
    expect(out.result.contextTokens).toBeNull();
    expect(out.failures).toEqual([{ source: "ps", status: 302 }, { source: "show", status: 302 }, { source: "models", status: 302 }]);
    expect(other.seen).toEqual([]);
  });

  it("goes on to the next source after a response over 1 MiB, or one that isn't JSON", async () => {
    const s = await server({
      "/api/ps": { ...PS, pad: "x".repeat(1_048_576) },
      "/api/show": (res: http.ServerResponse) => void res.end("not json secret-body-marker"),
      "/v1/models": LIST,
    });
    const out = await look(`${s.origin}/v1`);
    expect(out.result).toEqual({ contextTokens: 262_144, certain: true });
    expect(out.failures.map(f => [f.source, f.errName])).toEqual([["ps", "UpstreamResponseTooLargeError"], ["show", "SyntaxError"]]);
    expect(JSON.stringify(out.failures)).not.toContain("secret-body-marker");
  });

  it("goes on to the next source after a timeout, and a server that answers nothing is unreachable", async () => {
    const hang = (): void => undefined;
    const s = await server({ "/api/ps": hang, "/api/show": SHOW, "/v1/models": LIST });
    const out = await look(`${s.origin}/v1`, { timeoutMs: 200 });
    expect(out.result).toEqual({ contextTokens: 32_768, certain: true });
    expect(out.failures).toEqual([expect.objectContaining({ source: "ps", errName: "TimeoutError" })]);

    const dead = await server({ "/api/ps": hang, "/api/show": hang, "/v1/models": hang });
    expect(await look(`${dead.origin}/v1`, { timeoutMs: 200 })).toMatchObject({ reachable: false, result: { contextTokens: null, certain: false } });
  });

  it("asks all sources at once, so a silent server costs one timeout", async () => {
    let arrived = 0;
    let open = (): void => undefined;
    const allArrived = new Promise<void>(resolve => (open = resolve));
    const together = (json: unknown) => (res: http.ServerResponse): void => {
      arrived += 1;
      if (arrived === 3) open();
      void allArrived.then(() => res.end(JSON.stringify(json)));
    };
    const s = await server({ "/api/ps": together(PS), "/api/show": together(SHOW), "/v1/models": together(LIST) });
    expect(await look(`${s.origin}/v1`, { timeoutMs: 2_000 })).toMatchObject({ result: { contextTokens: 65_536, certain: true }, failures: [] });
  });
});
