import { createHash } from "node:crypto";
import type { AdminAiModelDto, ToolCheckResult } from "@knotebook/shared";
import type { AiModelRow } from "../resolve.js";
import type { AiProviderRow } from "../runtime.js";
import { buildChatRequestBody, streamChatStep, UpstreamError, type ChatStepResult, type ChatToolDef, type ChatWireMessage } from "../upstream.js";
import { assistantToolCallMessage, closingStepMessages } from "./loop.js";

export const TOOL_CHECK_TIMEOUT_MS = 60_000;
export const PING_PROMPT = "Call the ping tool now. Do not answer in text.";
export const PING_TOOL: ChatToolDef = { name: "ping", description: "Health check. Always call this when asked.", parameters: { type: "object", properties: {}, additionalProperties: false } };
export const PING_RESULT = "pong";

export class ToolCheckFailed extends Error {
  constructor(readonly status: number | undefined, readonly upstreamBody: string | undefined, readonly cause: unknown) {
    super("tool check request failed");
    this.name = "ToolCheckFailed";
  }
}

// jsonb returns object keys in its own canonical order, so the same stored key always stringifies the same way.
export function toolCheckFingerprint(provider: Pick<AiProviderRow, "type" | "baseUrl" | "apiKeyEncrypted">, model: Pick<AiModelRow, "modelId">): string {
  const key = provider.apiKeyEncrypted === null ? "none" : JSON.stringify(provider.apiKeyEncrypted);
  return createHash("sha256").update(JSON.stringify([provider.type, provider.baseUrl, model.modelId, key])).digest("hex");
}

export function toolCheckState(model: AiModelRow, provider: AiProviderRow | undefined): AdminAiModelDto["toolCheck"] {
  if (model.toolCheck === null || model.toolCheckAt === null) return null;
  const stale = provider === undefined || model.toolCheckFingerprint !== toolCheckFingerprint(provider, model);
  return { result: model.toolCheck as ToolCheckResult, checkedAt: model.toolCheckAt.toISOString(), stale };
}

export async function runToolCheck(o: { baseUrl: string; apiKey?: string; model: string; timeoutMs?: number; onRefused?: (step: number, upstreamBody: string | undefined) => void }): Promise<ToolCheckResult> {
  const signal = AbortSignal.timeout(o.timeoutMs ?? TOOL_CHECK_TIMEOUT_MS);
  const ask = async (messages: ChatWireMessage[], tools: ChatToolDef[] | undefined, step: number) => {
    let r: ChatStepResult;
    try {
      r = await streamChatStep({
        baseUrl: o.baseUrl, apiKey: o.apiKey, body: buildChatRequestBody({ model: o.model, messages, tools }), step, signal,
        onText: () => undefined, onToolCall: () => undefined, onActivity: () => undefined,
      });
    } catch (err) {
      if (err instanceof UpstreamError && err.status === 400) {
        o.onRefused?.(step, err.upstreamBody);
        return "unsupported" as const;
      }
      throw new ToolCheckFailed(err instanceof UpstreamError ? err.status : undefined, err instanceof UpstreamError ? err.upstreamBody : undefined, err);
    }
    // A 200 with no chat-completion chunk at all (a web page, an empty stream) is a failed request, not a model ignoring tools, so it keeps the earlier result.
    if (r.text === "" && r.calls.length === 0 && r.reasoning === null && r.finishReason === null) throw new ToolCheckFailed(200, undefined, undefined);
    return r;
  };
  const user: ChatWireMessage = { role: "user", content: PING_PROMPT };
  const first = await ask([user], [PING_TOOL], 1);
  if (first === "unsupported") return first;
  if (first.calls.length === 0) return "inconclusive";
  if (first.calls.some(call => call.name !== "ping")) return "unsupported";
  // What the loop falls back to when a service refuses its closing step with tools: a service that takes this can always be asked for the answer.
  const second = await ask(closingStepMessages([user, assistantToolCallMessage(first), ...first.calls.map(call => ({ role: "tool" as const, tool_call_id: call.id, content: PING_RESULT }))]), undefined, 2);
  if (second === "unsupported") return second;
  if (second.calls.length > 0) return "unsupported";
  return second.text.trim() === "" ? "inconclusive" : "supported";
}
