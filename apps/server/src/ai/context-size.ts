import { fetchErrorSummary, type FetchErrorSummary } from "../lib/fetch-error-summary.js";
import { readBoundedSseLines } from "./upstream.js";

/** Finds a model's context size on the model server (#779). The OpenAI API has no field for it, so this asks in the places servers are known to put it. */
export interface ContextSizeResult {
  contextTokens: number | null;
  /** False when the number is only what the model itself supports: the server may be running it with less. */
  certain: boolean;
}

export type ContextSizeSource = "ps" | "show" | "models";

/** Safe to log: no URL, no key, nothing the server sent but its status. */
export type ContextSizeFailure = { source: ContextSizeSource; status?: number } & Partial<FetchErrorSummary>;

export interface ContextSizeLookup {
  result: ContextSizeResult;
  /** False when no request got any response. */
  reachable: boolean;
  failures: ContextSizeFailure[];
}

const TIMEOUT_MS = 10_000;
const MAX_RESPONSE_BYTES = 1_048_576;

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

function records(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value) ? value.map(record) : [];
}

function positiveInt(value: unknown): number | null {
  return typeof value === "number" && Number.isSafeInteger(value) && value > 0 ? value : null;
}

/** Where a server's own API sits: next to the OpenAI-compatible `/v1`. */
function serverRoot(baseUrl: string): string {
  // Only the path is trimmed: trimming the whole string would turn `http://v1` into a URL for another host, which would then get the key.
  if (!URL.canParse(baseUrl)) return baseUrl;
  const url = new URL(baseUrl);
  return url.origin + url.pathname.replace(/\/+$/, "").replace(/\/v1$/, "");
}

export async function lookupContextSize(o: { baseUrl: string; apiKey?: string; model: string; timeoutMs?: number }): Promise<ContextSizeLookup> {
  async function getJson(source: ContextSizeSource, url: string, body?: object): Promise<{ json?: unknown; failure?: ContextSizeFailure }> {
    const headers: Record<string, string> = body === undefined ? {} : { "content-type": "application/json" };
    if (o.apiKey !== undefined) headers.authorization = `Bearer ${o.apiKey}`;
    const controller = new AbortController();
    let status: number | undefined;
    try {
      // redirect: "manual" for the same reason as in upstream.ts: the key must not follow a 302 to another host.
      const res = await fetch(url, {
        method: body === undefined ? "GET" : "POST",
        headers,
        body: body === undefined ? undefined : JSON.stringify(body),
        signal: AbortSignal.any([controller.signal, AbortSignal.timeout(o.timeoutMs ?? TIMEOUT_MS)]),
        redirect: "manual",
      });
      status = res.status;
      if (!res.ok || res.body === null) return { failure: { source, status } };
      const lines: string[] = [];
      for await (const line of readBoundedSseLines(res.body, undefined, MAX_RESPONSE_BYTES)) lines.push(line);
      return { json: JSON.parse(lines.join("\n")) as unknown };
    } catch (err) {
      return { failure: { source, status, ...fetchErrorSummary(err) } };
    } finally {
      // Closes the connection when the body was left unread.
      controller.abort();
    }
  }

  const root = serverRoot(o.baseUrl);
  // All at once: a server that never answers then costs one timeout, not three.
  const answers = await Promise.all([
    getJson("ps", `${root}/api/ps`),
    getJson("show", `${root}/api/show`, { model: o.model }),
    getJson("models", `${o.baseUrl}/models`),
  ]);
  const [ps, show, models] = answers.map(answer => record(answer.json)) as [Record<string, unknown>, Record<string, unknown>, Record<string, unknown>];
  const failures = answers.flatMap(answer => answer.failure ?? []);
  const reachable = answers.some(answer => answer.failure === undefined || answer.failure.status !== undefined);
  const found = (contextTokens: number | null, certain: boolean): ContextSizeLookup => ({ result: { contextTokens, certain }, reachable, failures });

  // Ollama lists a model pulled without a tag as `name:latest`.
  const names = [o.model, `${o.model}:latest`];
  for (const entry of records(ps.models)) {
    if (!names.includes(entry.model as string) && !names.includes(entry.name as string)) continue;
    const loaded = positiveInt(entry.context_length);
    if (loaded !== null) return found(loaded, true);
  }

  // `parameters` is the Modelfile text, one `name value` pair per line.
  const numCtx = typeof show.parameters === "string" ? /^num_ctx\s+(\d+)\s*$/m.exec(show.parameters) : null;
  const configured = numCtx ? positiveInt(Number(numCtx[1])) : null;
  if (configured !== null) return found(configured, true);

  const listed = records(models.data).find(entry => entry.id === o.model);
  for (const key of ["max_model_len", "context_length", "context_window"]) {
    const value = positiveInt(listed?.[key]);
    if (value !== null) return found(value, true);
  }

  for (const [key, value] of Object.entries(record(show.model_info))) {
    const supported = key.endsWith(".context_length") ? positiveInt(value) : null;
    if (supported !== null) return found(supported, false);
  }
  return found(null, false);
}
