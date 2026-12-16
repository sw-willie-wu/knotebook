import type { AiActionKind } from "./ai.js";

export const AI_SSE_EVENTS = { delta: "delta", done: "done", error: "error" } as const;
export interface AiSseErrorPayload {
  code: string;
  message: string;
}

export interface AiActionDto {
  id: string;
  name: string;
  applyMode: "direct" | "preview";
  kind: AiActionKind;
}

export interface AdminAiProviderDto {
  id: string;
  name: string;
  type: "openai_compatible" | "anthropic";
  baseUrl: string;
  enabled: boolean;
  hasKey: boolean;
  degraded: boolean;
  createdAt: string;
}

export interface AdminAiModelDto {
  id: string;
  providerId: string;
  modelId: string;
  displayName: string;
  purpose: "chat" | "embedding";
  isDefault: boolean;
  enabled: boolean;
  createdAt: string;
}

export interface AdminAiActionDto {
  id: string;
  name: string;
  systemPrompt: string;
  userTemplate: string;
  modelId: string | null;
  applyMode: "direct" | "preview";
  sortOrder: number;
  enabled: boolean;
  builtin: boolean;
  kind: AiActionKind;
}

export interface AdminAiEmbeddingDto {
  /** The model search reads; null until the first recompute finishes. */
  activeModelId: string | null;
  /** Set only while a switch is being recomputed in the background. */
  targetModelId: string | null;
  status: "idle" | "recomputing" | "failed";
  /** Short code of the last failure, e.g. `upstream_401`; null when none. */
  lastError: string | null;
  /** Notes with a current vector for the model being computed (the target, else the active model), out of all notes that have text. */
  progress: { done: number; total: number } | null;
}
