import { truncateBody } from "../ai/upstream.js";

export type EmbeddingErrorCode = "upstream_error" | "bad_response" | "unsupported_provider" | "provider_unavailable";

/** `detail` (an upstream body, cut to 2048 chars) is for the caller's log only; never put it in `last_error` or a response. */
export class EmbeddingError extends Error {
  constructor(
    readonly code: EmbeddingErrorCode,
    readonly status?: number,
    readonly detail?: string,
  ) {
    super(`embedding request failed: ${code}${status === undefined ? "" : ` (${status})`}`);
    this.name = "EmbeddingError";
  }
}

export interface EmbeddingClient {
  /** One vector per input, in input order. All vectors from one call have the same length. */
  embed(texts: readonly string[], signal: AbortSignal): Promise<number[][]>;
}

export interface EmbeddingProviderInfo {
  type: string;
  baseUrl: string;
  apiKey: string | undefined;
  modelId: string;
}

export type EmbeddingClientFactory = (provider: EmbeddingProviderInfo) => EmbeddingClient;

interface OpenAiEmbeddingResponse {
  data?: Array<{ index?: unknown; embedding?: unknown }>;
}

/**
 * `POST {baseUrl}/embeddings`, the shape OpenAI, Ollama, vLLM and most gateways accept.
 * `redirect: "manual"` for the same reason as the chat upstream: undici forwards our custom `authorization` header across origins, so a 3xx must end as an error.
 */
export function createOpenAiCompatibleEmbeddingClient(provider: EmbeddingProviderInfo): EmbeddingClient {
  return {
    async embed(texts, signal) {
      const headers: Record<string, string> = { "content-type": "application/json" };
      if (provider.apiKey !== undefined) headers.authorization = `Bearer ${provider.apiKey}`;
      const res = await fetch(`${provider.baseUrl}/embeddings`, {
        method: "POST",
        headers,
        body: JSON.stringify({ model: provider.modelId, input: texts, encoding_format: "float" }),
        signal,
        redirect: "manual",
      });
      if (!res.ok) throw new EmbeddingError("upstream_error", res.status, truncateBody(await res.text().catch(() => "")));

      let body: OpenAiEmbeddingResponse;
      try {
        body = (await res.json()) as OpenAiEmbeddingResponse;
      } catch {
        throw new EmbeddingError("bad_response", res.status);
      }
      if (!Array.isArray(body.data) || body.data.length !== texts.length) throw new EmbeddingError("bad_response", res.status);
      const out: Array<number[] | undefined> = new Array<number[] | undefined>(texts.length).fill(undefined);
      for (const [pos, entry] of body.data.entries()) {
        const index = typeof entry.index === "number" ? entry.index : pos;
        const vec = entry.embedding;
        if (!Number.isInteger(index) || index < 0 || index >= texts.length || out[index] !== undefined) throw new EmbeddingError("bad_response", res.status);
        if (!Array.isArray(vec) || vec.length === 0 || !vec.every(x => typeof x === "number" && Number.isFinite(x))) throw new EmbeddingError("bad_response", res.status);
        out[index] = vec as number[];
      }
      const dims = out[0]?.length;
      if (out.some(v => v === undefined || v.length !== dims)) throw new EmbeddingError("bad_response", res.status);
      return out as number[][];
    },
  };
}

/** Anthropic has no embeddings endpoint; only `openai_compatible` providers can serve an embedding model. */
export const defaultEmbeddingClientFactory: EmbeddingClientFactory = provider => {
  if (provider.type !== "openai_compatible") throw new EmbeddingError("unsupported_provider");
  return createOpenAiCompatibleEmbeddingClient(provider);
};
