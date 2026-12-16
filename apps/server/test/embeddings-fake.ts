import { randomUUID } from "node:crypto";
import { aiModels, aiProviders } from "../src/db/schema.js";
import type { Db } from "../src/db/index.js";
import { EmbeddingError, type EmbeddingClient, type EmbeddingClientFactory } from "../src/embeddings/client.js";
import { createAiRuntime } from "../src/ai/runtime.js";
import { PgVectorStore } from "../src/embeddings/store.js";
import type { EmbeddingRoundDeps } from "../src/embeddings/scan.js";

export const noopLog = { info: () => {}, warn: () => {} };

/** Vector of letter counts for a, b, c, d (plus 1 so no text maps to a zero vector): similar words give similar directions. */
export function fakeVector(text: string): number[] {
  const t = text.toLowerCase();
  return ["a", "b", "c", "d"].map(ch => t.split(ch).length - 1 + 1);
}

export interface FakeEmbedding {
  factory: EmbeddingClientFactory;
  calls: Array<{ modelId: string; texts: string[] }>;
  /** Model strings (`ai_models.model_id`) whose requests fail with this error. */
  failing: Map<string, EmbeddingError>;
}

export function createFakeEmbedding(): FakeEmbedding {
  const fake: FakeEmbedding = {
    calls: [],
    failing: new Map(),
    factory: provider => {
      const client: EmbeddingClient = {
        async embed(texts) {
          fake.calls.push({ modelId: provider.modelId, texts: [...texts] });
          const err = fake.failing.get(provider.modelId);
          if (err) throw err;
          // Different "models" get different dimensions so mixing them would be visible.
          return texts.map(t => (provider.modelId.startsWith("big") ? [...fakeVector(t), 1] : fakeVector(t)));
        },
      };
      return client;
    },
  };
  return fake;
}

export async function seedEmbeddingModel(db: Db, modelId = "emb-small", opts: { providerId?: string; type?: string } = {}): Promise<{ id: string; providerId: string }> {
  let providerId = opts.providerId;
  if (providerId === undefined) {
    const [p] = await db
      .insert(aiProviders)
      .values({ id: randomUUID(), name: "Emb", type: opts.type ?? "openai_compatible", baseUrl: "http://localhost:9/v1" })
      .returning({ id: aiProviders.id });
    providerId = p!.id;
  }
  const [m] = await db.insert(aiModels).values({ providerId, modelId, displayName: modelId, purpose: "embedding" }).returning({ id: aiModels.id });
  return { id: m!.id, providerId };
}

export function roundDeps(db: Db, fake: FakeEmbedding, over: Partial<EmbeddingRoundDeps> = {}): EmbeddingRoundDeps {
  return { db, store: new PgVectorStore(db), log: noopLog, appSecret: "a".repeat(64), runtime: createAiRuntime(), clientFactory: fake.factory, ...over };
}
