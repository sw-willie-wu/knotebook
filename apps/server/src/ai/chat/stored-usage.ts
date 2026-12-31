import { z } from "zod";
import type { ChatReadCut, ChatUsageDto, UsageParts, UsageUnit } from "@knotebook/shared";

/** What is kept of one request's size (#779). */
export interface StoredUsage {
  unit: UsageUnit;
  limit: number;
  total: number;
  reported: boolean;
  /** Estimates as made, not scaled to `total`. */
  parts: UsageParts;
  /** `ai_models.id` */
  modelId: string;
  /** The memory held a summary. */
  summary?: true;
  /** The newest message left out because it couldn't be condensed. */
  omittedThroughSeq?: number;
  condenseFailed?: true;
  readCut?: ChatReadCut;
}

const size = z.number().finite().nonnegative();
const storedUsage: z.ZodType<StoredUsage, z.ZodTypeDef, unknown> = z.object({
  unit: z.enum(["token", "char"]),
  limit: z.number().int().positive(),
  total: z.number().int().nonnegative(),
  reported: z.boolean(),
  parts: z.object({ fixed: size, memory: size, question: size, read: size }),
  modelId: z.string(),
  summary: z.literal(true).optional(),
  omittedThroughSeq: z.number().int().positive().optional(),
  condenseFailed: z.literal(true).optional(),
  // A reason only a later release knows costs the reason, not the sizes.
  readCut: z.enum(["room", "calls", "time"]).optional().catch(undefined),
});

/** Null for anything else: a later release may have stored another shape before a rollback. */
export function readStoredUsage(value: unknown): StoredUsage | null {
  const parsed = storedUsage.safeParse(value);
  return parsed.success ? parsed.data : null;
}

function scaledParts(parts: UsageParts, total: number): UsageParts {
  const keys = ["fixed", "memory", "question", "read"] as const;
  const sum = keys.reduce((n, key) => n + parts[key], 0);
  const scaled = { fixed: 0, memory: 0, question: 0, read: 0 };
  let largest: (typeof keys)[number] = "fixed";
  let left = total;
  for (const key of keys) {
    scaled[key] = sum === 0 ? 0 : Math.round((parts[key] * total) / sum);
    left -= scaled[key];
    if (parts[key] > parts[largest]) largest = key;
  }
  scaled[largest] += left;
  return scaled;
}

export function chatUsageDto(usage: StoredUsage, o: { condense: ChatUsageDto["condense"]; estimatedAfterCondensing?: boolean }): ChatUsageDto {
  return {
    unit: usage.unit,
    limit: usage.limit,
    total: usage.total,
    parts: scaledParts(usage.parts, usage.total),
    reported: usage.reported,
    ...(usage.summary ? { summary: true as const } : {}),
    ...(o.estimatedAfterCondensing ? { estimatedAfterCondensing: true as const } : {}),
    condense: o.condense,
  };
}
