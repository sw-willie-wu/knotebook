export type SiteLimitCategory =
  | "uploadsNotes"
  | "parseWorkers"
  | "rateLimits"
  | "bulkTransfer"
  | "attachmentExtraction"
  | "signIn"
  | "aiChatModel"
  | "aiChatReading"
  | "aiChatStorage";
export type SiteLimitUnit = "bytes" | "mib" | "ms" | "seconds" | "count";

export interface SiteLimitDef {
  type: "int";
  unit: SiteLimitUnit;
  default: number | "auto";
  /** Admin page range (inclusive); env values have their own range in config.ts. */
  min: number;
  max: number;
  /** Existing env names only; don't add new ones. */
  env?: "NOTE_MAX_BYTES" | "PARSE_WORKERS" | "PARSE_WORKER_MEMORY_MB" | "PARSE_TIMEOUT_MS" | "PARSE_QUEUE_WAIT_MS";
  category: SiteLimitCategory;
  /** Display only; server tests assert it equals the constant in rate-limit.ts. */
  windowMs?: number;
  input: { unit: "mib" | "seconds" | "hours" | "count"; step: number };
}

export const SITE_LIMITS = {
  uploadMaxMib: { type: "int", unit: "mib", default: 50, min: 1, max: 1_048_576, category: "uploadsNotes", input: { unit: "mib", step: 1 } },
  uploadMediaMaxMib: { type: "int", unit: "mib", default: 100, min: 10, max: 1_048_576, category: "uploadsNotes", input: { unit: "mib", step: 1 } },
  // The collab WebSocket's message cap is sized from this max at startup (collabMaxPayloadBytes).
  noteMaxBytes: { type: "int", unit: "bytes", default: 5_242_880, min: 1_048_576, max: 5_242_880, env: "NOTE_MAX_BYTES", category: "uploadsNotes", input: { unit: "mib", step: 1 } },
  parseWorkers: { type: "int", unit: "count", default: "auto", min: 1, max: 32, env: "PARSE_WORKERS", category: "parseWorkers", input: { unit: "count", step: 1 } },
  parseWorkerMemoryMb: { type: "int", unit: "mib", default: 1_024, min: 512, max: 16_384, env: "PARSE_WORKER_MEMORY_MB", category: "parseWorkers", input: { unit: "mib", step: 1 } },
  // Jobs run up to 4x this, which must stay below setTimeout's 2^31-1 ms.
  parseTimeoutMs: { type: "int", unit: "ms", default: 10_000, min: 4_000, max: 600_000, env: "PARSE_TIMEOUT_MS", category: "parseWorkers", input: { unit: "seconds", step: 1 } },
  parseQueueWaitMs: { type: "int", unit: "ms", default: "auto", min: 5_000, max: 3_600_000, env: "PARSE_QUEUE_WAIT_MS", category: "parseWorkers", input: { unit: "seconds", step: 1 } },
  rateTokenRead: { type: "int", unit: "count", default: 300, min: 30, max: 1_000_000, category: "rateLimits", windowMs: 60_000, input: { unit: "count", step: 1 } },
  rateTokenWrite: { type: "int", unit: "count", default: 60, min: 6, max: 1_000_000, category: "rateLimits", windowMs: 600_000, input: { unit: "count", step: 1 } },
  rateContentRead: { type: "int", unit: "count", default: 120, min: 12, max: 1_000_000, category: "rateLimits", windowMs: 60_000, input: { unit: "count", step: 1 } },
  rateEdit: { type: "int", unit: "count", default: 30, min: 3, max: 1_000_000, category: "rateLimits", windowMs: 60_000, input: { unit: "count", step: 1 } },
  rateSearch: { type: "int", unit: "count", default: 60, min: 6, max: 1_000_000, category: "rateLimits", windowMs: 60_000, input: { unit: "count", step: 1 } },
  rateUpload: { type: "int", unit: "count", default: 120, min: 12, max: 1_000_000, category: "rateLimits", windowMs: 600_000, input: { unit: "count", step: 1 } },
  rateAi: { type: "int", unit: "count", default: 30, min: 3, max: 1_000_000, category: "rateLimits", windowMs: 60_000, input: { unit: "count", step: 1 } },
  rateTransferExport: { type: "int", unit: "count", default: 10, min: 1, max: 1_000_000, category: "rateLimits", windowMs: 3_600_000, input: { unit: "count", step: 1 } },
  rateTransferWrite: { type: "int", unit: "count", default: 30, min: 3, max: 1_000_000, category: "rateLimits", windowMs: 60_000, input: { unit: "count", step: 1 } },
  rateAiChat: { type: "int", unit: "count", default: 120, min: 32, max: 1_000_000, category: "rateLimits", windowMs: 600_000, input: { unit: "count", step: 1 } },
  rateAiChatAutoNotes: { type: "int", unit: "count", default: 20, min: 1, max: 1_000_000, category: "rateLimits", windowMs: 3_600_000, input: { unit: "count", step: 1 } },
  rateAiChatAutoEdits: { type: "int", unit: "count", default: 60, min: 1, max: 1_000_000, category: "rateLimits", windowMs: 3_600_000, input: { unit: "count", step: 1 } },
  exportConcurrency: { type: "int", unit: "count", default: 1, min: 1, max: 1_000, category: "bulkTransfer", input: { unit: "count", step: 1 } },
  exportMaxNotes: { type: "int", unit: "count", default: 3_000, min: 100, max: 100_000, category: "bulkTransfer", input: { unit: "count", step: 1 } },
  exportPerUser: { type: "int", unit: "count", default: 1, min: 1, max: 1_000, category: "bulkTransfer", input: { unit: "count", step: 1 } },
  exportQueueMax: { type: "int", unit: "count", default: 20, min: 1, max: 100_000, category: "bulkTransfer", input: { unit: "count", step: 1 } },
  exportQueueWaitMs: { type: "int", unit: "ms", default: 45_000, min: 10_000, max: 86_400_000, category: "bulkTransfer", input: { unit: "seconds", step: 1 } },
  exportIdleMs: { type: "int", unit: "ms", default: 60_000, min: 10_000, max: 600_000, category: "bulkTransfer", input: { unit: "seconds", step: 1 } },
  // PDFium can't read a PDF with a cross-reference stream whose offsets pass 4 GiB.
  extractFileMaxMib: { type: "int", unit: "mib", default: 128, min: 1, max: 4_096, category: "attachmentExtraction", input: { unit: "mib", step: 1 } },
  extractMaxPages: { type: "int", unit: "count", default: 1_000, min: 10, max: 5_000, category: "attachmentExtraction", input: { unit: "count", step: 1 } },
  // UTF-16 code units.
  extractTextMaxChars: { type: "int", unit: "count", default: 1_048_576, min: 65_536, max: 4_194_304, category: "attachmentExtraction", input: { unit: "count", step: 1 } },
  extractTimeoutMs: { type: "int", unit: "ms", default: 600_000, min: 10_000, max: 3_600_000, category: "attachmentExtraction", input: { unit: "seconds", step: 1 } },
  rateExtractionRetry: { type: "int", unit: "count", default: 30, min: 3, max: 1_000_000, category: "attachmentExtraction", windowMs: 3_600_000, input: { unit: "count", step: 1 } },
  // Chrome caps a cookie's lifetime at 400 days.
  sessionTtlSeconds: { type: "int", unit: "seconds", default: 604_800, min: 3_600, max: 34_560_000, category: "signIn", input: { unit: "hours", step: 1 } },
  apiTokensPerUser: { type: "int", unit: "count", default: 20, min: 1, max: 1_000, category: "signIn", input: { unit: "count", step: 1 } },
  aiChatMaxSteps: { type: "int", unit: "count", default: 16, min: 2, max: 100, category: "aiChatModel", input: { unit: "count", step: 1 } },
  aiChatTimeoutMs: { type: "int", unit: "ms", default: 600_000, min: 30_000, max: 3_600_000, category: "aiChatModel", input: { unit: "seconds", step: 1 } },
  // Node's fetch gives up after 300 s without any bytes, so a longer limit wouldn't help with a service that sends nothing.
  aiChatIdleMs: { type: "int", unit: "ms", default: 60_000, min: 30_000, max: 300_000, category: "aiChatModel", input: { unit: "seconds", step: 1 } },
  aiChatQuestionChars: { type: "int", unit: "count", default: 4_000, min: 1_000, max: 8_000, category: "aiChatModel", input: { unit: "count", step: 1 } },
  aiChatStepTextChars: { type: "int", unit: "count", default: 40_000, min: 4_000, max: 40_000, category: "aiChatModel", input: { unit: "count", step: 1 } },
  aiChatResponseBytes: { type: "int", unit: "bytes", default: 16_777_216, min: 4_194_304, max: 67_108_864, category: "aiChatModel", input: { unit: "mib", step: 1 } },
  aiChatHistoryChars: { type: "int", unit: "count", default: 12_000, min: 8_000, max: 1_000_000, category: "aiChatModel", input: { unit: "count", step: 1 } },
  aiChatAnsweringPerUser: { type: "int", unit: "count", default: 3, min: 1, max: 5, category: "aiChatModel", input: { unit: "count", step: 1 } },
  aiChatMaxToolCalls: { type: "int", unit: "count", default: 24, min: 2, max: 120, category: "aiChatReading", input: { unit: "count", step: 1 } },
  aiChatToolResultChars: { type: "int", unit: "count", default: 40_000, min: 16_000, max: 1_000_000, category: "aiChatReading", input: { unit: "count", step: 1 } },
  aiChatListChars: { type: "int", unit: "count", default: 8_000, min: 8_000, max: 200_000, category: "aiChatReading", input: { unit: "count", step: 1 } },
  aiChatReferencesListChars: { type: "int", unit: "count", default: 8_000, min: 4_000, max: 200_000, category: "aiChatReading", input: { unit: "count", step: 1 } },
  aiChatSearchLimit: { type: "int", unit: "count", default: 10, min: 1, max: 50, category: "aiChatReading", input: { unit: "count", step: 1 } },
  aiChatListNotesLimit: { type: "int", unit: "count", default: 30, min: 1, max: 50, category: "aiChatReading", input: { unit: "count", step: 1 } },
  aiChatConversationsPerUser: { type: "int", unit: "count", default: 200, min: 10, max: 2_000, category: "aiChatStorage", input: { unit: "count", step: 1 } },
  aiChatMessagesPerConversation: { type: "int", unit: "count", default: 200, min: 20, max: 200, category: "aiChatStorage", input: { unit: "count", step: 1 } },
  aiChatReferencesPerConversation: { type: "int", unit: "count", default: 200, min: 10, max: 200, category: "aiChatStorage", input: { unit: "count", step: 1 } },
} as const satisfies Record<string, SiteLimitDef>;
export type SiteLimitKey = keyof typeof SITE_LIMITS;

/** Order matters: validation reports only the first failing key, and API items follow it. */
export const SITE_LIMIT_KEYS: readonly SiteLimitKey[] = Object.freeze(Object.keys(SITE_LIMITS) as SiteLimitKey[]);

/** Indexing SITE_LIMITS with a variable key gives a union where `.env`/`.windowMs` are TS2339; this widens it. */
export function siteLimitDef(key: SiteLimitKey): SiteLimitDef {
  const d: SiteLimitDef = SITE_LIMITS[key];
  return d;
}

const STEP_FACTORS: Readonly<Record<string, number>> = {
  "count/count": 1,
  "mib/mib": 1,
  "seconds/seconds": 1,
  "ms/ms": 1,
  "bytes/mib": 1_048_576,
  "ms/seconds": 1_000,
  "seconds/hours": 3_600,
};

export function siteLimitStep(key: SiteLimitKey): number {
  const d = siteLimitDef(key);
  const pair = `${d.unit}/${d.input.unit}`;
  const factor = STEP_FACTORS[pair];
  if (factor === undefined) throw new Error(`siteLimitStep: unsupported unit pair ${pair} (${key})`);
  return d.input.step * factor;
}

export type SiteLimitSource = "env" | "admin" | "default" | "auto";

export interface SiteLimitItemDto {
  key: SiteLimitKey;
  value: number;
  source: SiteLimitSource;
  locked: boolean;
  /** The `site_limits` value, returned even when env-locked or ignored. */
  stored: number | null;
  /** The stored value is outside the current range and not applied. */
  storedIgnored?: true;
  autoValue?: number;
  autoSource?: "cpu" | "memory";
}

export interface SiteLimitChangeDto {
  id: string;
  /** Keys not in the registry are returned as-is (the UI shows the raw key). */
  key: string;
  oldValue: number | null;
  newValue: number | null;
  oldEffective: number;
  newEffective: number;
  /** null: the account no longer exists. */
  actor: { id: string; email: string; displayName: string | null } | null;
  changedAt: string;
}

export interface SiteLimitsDto {
  items: SiteLimitItemDto[];
  machine: {
    cpus: number;
    cpuSource: "cgroup-v2" | "cgroup-v1" | "os";
    memoryBytes: number;
    memorySource: "cgroup-v2" | "cgroup-v1" | "os";
  };
  /** Latest 50, changed_at DESC, id DESC. */
  changes: SiteLimitChangeDto[];
}

/** `null` restores the default or auto value. */
export interface SiteLimitsPatchBody {
  set: Partial<Record<SiteLimitKey, number | null>>;
}
