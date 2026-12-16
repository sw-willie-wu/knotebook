import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { AdminAiEmbeddingDto } from "@knotebook/shared";
import { sendError } from "../http/errors.js";
import type { Db } from "../db/index.js";
import type { AiRuntime } from "../ai/runtime.js";
import { embeddingProgress } from "../embeddings/scan.js";
import { cancelEmbeddingSwitch, checkEmbeddingModel, disableEmbedding, getEmbeddingState, requestEmbeddingModel } from "../embeddings/state.js";
import type { VectorStore } from "../embeddings/store.js";

export interface AdminEmbeddingRouteDeps {
  db: Db;
  runtime: AiRuntime;
  store: VectorStore;
}

const putSchema = z.object({ modelId: z.string().uuid() });

const MODEL_ERRORS = {
  not_found: [404, "not_found", "No AI model with that id."],
  not_embedding: [400, "invalid_body", "That model isn't an embedding model."],
  disabled: [400, "invalid_body", "That model or its provider is disabled."],
  unsupported_provider: [400, "invalid_body", "Embedding models need an OpenAI-compatible provider."],
} as const;

export function adminEmbeddingRoutes(deps: AdminEmbeddingRouteDeps) {
  async function view(): Promise<AdminEmbeddingDto> {
    const state = await getEmbeddingState(deps.db);
    const shown = state.targetModelId ?? state.activeModelId;
    return {
      activeModelId: state.activeModelId,
      targetModelId: state.targetModelId,
      status: state.targetModelId !== null ? "recomputing" : state.lastError !== null ? "failed" : "idle",
      lastError: state.lastError,
      progress: shown === null ? null : await embeddingProgress(deps.db, shown),
    };
  }
  type AdminEmbeddingDto = AdminAiEmbeddingDto;

  return async function register(app: FastifyInstance): Promise<void> {
    app.get("/api/admin/ai/embedding", { preHandler: app.requireAdmin }, async () => view());

    // Choose the model search uses. A different model is computed in the background and takes over only when complete; the same model as the active one cancels a running switch.
    app.put("/api/admin/ai/embedding", { preHandler: app.requireAdmin }, async (request, reply) => {
      const parsed = putSchema.safeParse(request.body);
      if (!parsed.success) return sendError(reply, 400, "invalid_body", parsed.error.issues[0]?.message ?? "Invalid request body.");
      const modelId = parsed.data.modelId.toLowerCase();
      const check = await checkEmbeddingModel(deps.db, modelId);
      if (check !== "ok") {
        const [status, code, message] = MODEL_ERRORS[check];
        return sendError(reply, status, code, message);
      }
      await requestEmbeddingModel(deps.db, deps.store, modelId);
      deps.runtime.kickEmbedding?.();
      return reply.send(await view());
    });

    // Abandon a running switch; the active model stays and the partial vectors are deleted.
    app.post("/api/admin/ai/embedding/cancel", { preHandler: app.requireAdmin }, async (_request, reply) => {
      if (!(await cancelEmbeddingSwitch(deps.db, deps.store))) return sendError(reply, 409, "no_embedding_switch", "No embedding switch is running.");
      return reply.send(await view());
    });

    // Turn semantic search off and delete all vectors.
    app.delete("/api/admin/ai/embedding", { preHandler: app.requireAdmin }, async (_request, reply) => {
      await disableEmbedding(deps.db, deps.store);
      return reply.code(204).send();
    });
  };
}
