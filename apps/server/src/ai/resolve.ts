import type { Db } from "../db/index.js";
import { aiModels, aiProviders } from "../db/schema.js";
import { toolCheckFingerprint } from "./chat/tool-check.js";
import type { AiProviderRow } from "./runtime.js";

export type AiModelRow = typeof aiModels.$inferSelect;

export interface AiSnapshot {
  models: AiModelRow[];
  providers: AiProviderRow[];
}

/** One snapshot shared by `GET /api/ai/actions` and `POST /api/ai`; no per-action queries. */
export async function loadAiSnapshot(db: Db): Promise<AiSnapshot> {
  const [models, providers] = await Promise.all([db.select().from(aiModels), db.select().from(aiProviders)]);
  return { models, providers };
}

/**
 * `isDefault` is only an ordering preference, not an availability switch: a missing,
 * disabled or deleted default must not make AI silently disappear. Also returns `provider`
 * (consistent with `model.providerId`) so POST doesn't query again and drift from the model
 * it resolved. The degraded set (`AiRuntime.degraded`) doesn't take part: degradation is an
 * actionable error and must not quietly switch models; callers consult it before calling upstream.
 */
export function resolveActionModel(
  action: { modelId: string | null },
  snapshot: AiSnapshot
): { model: AiModelRow; provider: AiProviderRow } | null {
  const providerById = new Map(snapshot.providers.map(p => [p.id, p]));

  if (action.modelId !== null) {
    const bound = snapshot.models.find(m => m.id === action.modelId);
    if (bound?.enabled) {
      const provider = providerById.get(bound.providerId);
      if (provider?.enabled) return { model: bound, provider };
    }
  }

  const candidates: Array<{ model: AiModelRow; provider: AiProviderRow }> = [];
  for (const model of snapshot.models) {
    if (!model.enabled || model.purpose !== "chat") continue;
    const provider = providerById.get(model.providerId);
    if (provider?.enabled) candidates.push({ model, provider });
  }
  if (candidates.length === 0) return null;

  candidates.sort((a, b) => byPreference(a.model, b.model));

  return candidates[0];
}

function byPreference(a: AiModelRow, b: AiModelRow): number {
  if (a.isDefault !== b.isDefault) return a.isDefault ? -1 : 1;
  const byCreatedAt = a.createdAt.getTime() - b.createdAt.getTime();
  if (byCreatedAt !== 0) return byCreatedAt;
  return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
}

export type ChatModelResolution = { ok: true; model: AiModelRow; provider: AiProviderRow } | { ok: false; reason: "no_model" | "anthropic_only" | "not_checked" };

export function resolveChatModel(snapshot: AiSnapshot): ChatModelResolution {
  const providerById = new Map(snapshot.providers.map(p => [p.id, p]));
  const usable = snapshot.models.flatMap(model => {
    const provider = providerById.get(model.providerId);
    return model.enabled && model.purpose === "chat" && provider?.enabled ? [{ model, provider }] : [];
  });
  if (usable.length === 0) return { ok: false, reason: "no_model" };
  const compatible = usable.filter(c => c.provider.type === "openai_compatible");
  if (compatible.length === 0) return { ok: false, reason: "anthropic_only" };
  const checked = compatible.filter(c => c.model.toolCheck === "supported" && c.model.toolCheckFingerprint === toolCheckFingerprint(c.provider, c.model));
  if (checked.length === 0) return { ok: false, reason: "not_checked" };
  checked.sort((a, b) => byPreference(a.model, b.model));
  return { ok: true, ...checked[0]! };
}
