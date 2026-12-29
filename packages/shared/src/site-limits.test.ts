import { describe, expect, it } from "vitest";
import { LINK_URL_MAX } from "./references.js";
import { SITE_LIMIT_KEYS, SITE_LIMITS, siteLimitDef, siteLimitStep, type SiteLimitDef } from "./site-limits.js";

describe("site limits registry", () => {
  it("49 entries, in the same order as SITE_LIMIT_KEYS", () => {
    expect(SITE_LIMIT_KEYS).toEqual(Object.keys(SITE_LIMITS));
    expect(SITE_LIMIT_KEYS).toHaveLength(49);
  });

  it("every default is within range and aligned to the step", () => {
    for (const key of SITE_LIMIT_KEYS) {
      const d = siteLimitDef(key);
      if (d.default === "auto") continue;
      expect(d.default, key).toBeGreaterThanOrEqual(d.min);
      expect(d.default, key).toBeLessThanOrEqual(d.max);
      expect(d.default % siteLimitStep(key), key).toBe(0);
    }
  });

  it("min/max are aligned to the step, 0 <= min <= max <= 2^31-1", () => {
    for (const key of SITE_LIMIT_KEYS) {
      const d = siteLimitDef(key);
      const step = siteLimitStep(key);
      expect(d.min % step, key).toBe(0);
      expect(d.max % step, key).toBe(0);
      expect(d.min, key).toBeGreaterThanOrEqual(0);
      expect(d.min, key).toBeLessThanOrEqual(d.max);
      expect(d.max, key).toBeLessThanOrEqual(2 ** 31 - 1);
    }
  });

  it("exactly 5 have an env", () => {
    expect(SITE_LIMIT_KEYS.filter((k) => siteLimitDef(k).env)).toEqual([
      "noteMaxBytes",
      "parseWorkers",
      "parseWorkerMemoryMb",
      "parseTimeoutMs",
      "parseQueueWaitMs",
    ]);
  });

  it("siteLimitStep", () => {
    expect(siteLimitStep("noteMaxBytes")).toBe(1_048_576);
    expect(siteLimitStep("uploadMaxMib")).toBe(1);
    expect(siteLimitStep("parseTimeoutMs")).toBe(1_000);
    expect(siteLimitStep("sessionTtlSeconds")).toBe(3_600);
    expect(siteLimitStep("parseWorkerMemoryMb")).toBe(1);
    expect(siteLimitStep("rateEdit")).toBe(1);
  });

  it("only rate* has windowMs", () => {
    for (const key of SITE_LIMIT_KEYS) {
      const w = siteLimitDef(key).windowMs;
      if (key.startsWith("rate")) expect(w, key).toBeGreaterThan(0);
      else expect(w, key).toBeUndefined();
    }
  });

  it("each entry's default and range are pinned verbatim", () => {
    const expected: Record<string, SiteLimitDef> = {
    uploadMaxMib: { type: "int", unit: "mib", default: 50, min: 1, max: 1_048_576, category: "uploadsNotes", input: { unit: "mib", step: 1 } },
    uploadMediaMaxMib: { type: "int", unit: "mib", default: 100, min: 10, max: 1_048_576, category: "uploadsNotes", input: { unit: "mib", step: 1 } },
    noteMaxBytes: { type: "int", unit: "bytes", default: 5_242_880, min: 1_048_576, max: 5_242_880, env: "NOTE_MAX_BYTES", category: "uploadsNotes", input: { unit: "mib", step: 1 } },
    parseWorkers: { type: "int", unit: "count", default: "auto", min: 1, max: 32, env: "PARSE_WORKERS", category: "parseWorkers", input: { unit: "count", step: 1 } },
    parseWorkerMemoryMb: { type: "int", unit: "mib", default: 1_024, min: 512, max: 16_384, env: "PARSE_WORKER_MEMORY_MB", category: "parseWorkers", input: { unit: "mib", step: 1 } },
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
    extractFileMaxMib: { type: "int", unit: "mib", default: 128, min: 1, max: 4_096, category: "attachmentExtraction", input: { unit: "mib", step: 1 } },
    extractMaxPages: { type: "int", unit: "count", default: 1_000, min: 10, max: 5_000, category: "attachmentExtraction", input: { unit: "count", step: 1 } },
    extractTextMaxChars: { type: "int", unit: "count", default: 1_048_576, min: 65_536, max: 4_194_304, category: "attachmentExtraction", input: { unit: "count", step: 1 } },
    extractTimeoutMs: { type: "int", unit: "ms", default: 600_000, min: 10_000, max: 3_600_000, category: "attachmentExtraction", input: { unit: "seconds", step: 1 } },
    rateExtractionRetry: { type: "int", unit: "count", default: 30, min: 3, max: 1_000_000, category: "attachmentExtraction", windowMs: 3_600_000, input: { unit: "count", step: 1 } },
    sessionTtlSeconds: { type: "int", unit: "seconds", default: 604_800, min: 3_600, max: 34_560_000, category: "signIn", input: { unit: "hours", step: 1 } },
    apiTokensPerUser: { type: "int", unit: "count", default: 20, min: 1, max: 1_000, category: "signIn", input: { unit: "count", step: 1 } },
    aiChatMaxSteps: { type: "int", unit: "count", default: 16, min: 2, max: 100, category: "aiChatModel", input: { unit: "count", step: 1 } },
    aiChatTimeoutMs: { type: "int", unit: "ms", default: 240_000, min: 30_000, max: 3_600_000, category: "aiChatModel", input: { unit: "seconds", step: 1 } },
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
    };
    expect(SITE_LIMITS).toEqual(expected);
  });

  it("the chat time limits can be set so idle ≤ total at every default and at the range ends", () => {
    for (const end of ["default", "min", "max"] as const) expect(SITE_LIMITS.aiChatIdleMs[end], end).toBeLessThanOrEqual(SITE_LIMITS.aiChatTimeoutMs[end]);
  });

  it("the history floor is the question cap, so the latest question is always sent in full", () => {
    expect(SITE_LIMITS.aiChatHistoryChars.min).toBe(SITE_LIMITS.aiChatQuestionChars.max);
  });

  it("restoring either the AI chat rate limit or the steps per question to its default always leaves a valid pair", () => {
    expect(SITE_LIMITS.rateAiChat.default).toBeGreaterThanOrEqual(SITE_LIMITS.aiChatMaxSteps.max);
    expect(SITE_LIMITS.rateAiChat.min).toBeGreaterThanOrEqual(SITE_LIMITS.aiChatMaxSteps.default);
  });

  it("the automatic queue wait at the longest parse time can also be set by hand", () => {
    expect(4 * SITE_LIMITS.parseTimeoutMs.max + 5_000).toBeLessThanOrEqual(SITE_LIMITS.parseQueueWaitMs.max);
  });

  it("the idle limit goes no higher than fetch's own 300 s limit without data", () => {
    expect(SITE_LIMITS.aiChatIdleMs.max).toBe(300_000);
  });

  it("the reference list's floor fits one longest link", () => {
    expect(SITE_LIMITS.aiChatReferencesListChars.min).toBeGreaterThan(LINK_URL_MAX);
  });

  it("siteLimitStep throws for a unit pairing not in the allow table", () => {
    const real = SITE_LIMITS.rateEdit;
    const mutable = SITE_LIMITS as unknown as Record<string, { input: { unit: string; step: number } }>;
    const saved = mutable.rateEdit!.input;
    try {
      mutable.rateEdit!.input = { unit: "hours", step: 1 };
      expect(() => siteLimitStep("rateEdit")).toThrow(/unsupported unit pair count\/hours/);
    } finally {
      mutable.rateEdit!.input = saved;
    }
    expect(real.input.unit).toBe("count");
  });

  it("documents and media have the same maximum", () => {
    expect(SITE_LIMITS.uploadMaxMib.max).toBe(SITE_LIMITS.uploadMediaMaxMib.max);
  });
});
