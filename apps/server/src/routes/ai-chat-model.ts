import type { FastifyReply } from "fastify";
import type { AppConfig } from "../config.js";
import type { Db } from "../db/index.js";
import type { ChatLoopInput } from "../ai/chat/loop.js";
import { AiKeyDecryptError, decryptApiKey } from "../ai/crypto.js";
import { loadAiSnapshot, resolveChatModel, type AiModelRow } from "../ai/resolve.js";
import type { AiProviderRow, AiRuntime } from "../ai/runtime.js";
import { sendError } from "../http/errors.js";

const AI_UNAVAILABLE_MESSAGE = "This AI service is unavailable right now. Contact the site admin.";

export interface ChatModelInUse { model: AiModelRow; provider: AiProviderRow; upstream: ChatLoopInput["upstream"] }

/** Null once a 503 has been sent: no usable model, or its key can't be decrypted. */
export async function chatModelOr503(deps: { db: Db; config: AppConfig; runtime: AiRuntime }, reply: FastifyReply): Promise<ChatModelInUse | null> {
  const resolved = resolveChatModel(await loadAiSnapshot(deps.db));
  if (!resolved.ok) {
    reply.code(503).send({ error: { code: "ai_chat_unavailable", message: "AI chat isn't available on this site right now. Contact the site admin.", reason: resolved.reason } });
    return null;
  }
  const { model, provider } = resolved;
  const keyUnusable = (): null => {
    sendError(reply, 503, "provider_unavailable", AI_UNAVAILABLE_MESSAGE);
    return null;
  };
  // resolveChatModel doesn't look at the degraded set, so a changed APP_SECRET stops chat here.
  if (deps.runtime.degraded.has(provider.id)) return keyUnusable();
  // A NULL key is allowed (local servers).
  let apiKey: string | undefined;
  if (provider.apiKeyEncrypted !== null) {
    try {
      apiKey = decryptApiKey(deps.config.appSecret, provider.apiKeyEncrypted, provider.id);
    } catch (err) {
      if (!(err instanceof AiKeyDecryptError)) throw err;
      deps.runtime.degraded.add(provider.id);
      return keyUnusable();
    }
  }
  return { model, provider, upstream: { baseUrl: provider.baseUrl, apiKey, model: model.modelId, hasStoredKey: provider.apiKeyEncrypted !== null } };
}
