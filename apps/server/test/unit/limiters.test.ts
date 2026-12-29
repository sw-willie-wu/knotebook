/** #397: `http/limiters.ts`: merging limiters, and the 13 tunable limiters read `siteLimits`. */
import { describe, expect, it } from "vitest";
import { SITE_LIMIT_KEYS, type SiteLimitKey } from "@knotebook/shared";
import { FixedWindowLimiter } from "../../src/http/rate-limit.js";
import { ADJUSTABLE_LIMITER_KEYS, buildAdjustableLimiters, buildFixedLimiters, mergeLimiters, type Limiters } from "../../src/http/limiters.js";
import { SiteLimits } from "../../src/site-limits/store.js";
import { testConfig } from "../helpers.js";

const EXPECTED_KEYS = [
  "ai", "aiChat", "authorize", "avatarRefresh", "bearerMiss", "chatAutoEdit", "chatAutoNote", "collabToken", "comment", "commentRead", "contentRead", "dcr", "edit", "extractionRetry", "favorite", "folder", "oidcCallback", "oidcLogin",
  "oneTimeLinkAttempt", "oneTimeLinkMiss", "patCreate", "personalAiAction", "publicLink", "publicMiss", "publicNote", "publicUpload", "publicWidth",
  "register", "search", "slugPatch", "tag", "tokenEndpoint", "tokenRead", "tokenRename", "tokenWrite", "transferExport", "transferWrite",
  "upload", "userSuggest",
];

const base = (): Limiters => {
  const siteLimits = SiteLimits.defaults({ machine: testConfig.machine });
  return { ...buildFixedLimiters(), ...buildAdjustableLimiters(siteLimits) };
};

describe("mergeLimiters", () => {
  it("uses the overriding one", () => {
    const b = base();
    const mine = new FixedWindowLimiter({ limit: 3, windowMs: 60_000 });
    const merged = mergeLimiters(b, { edit: mine });
    expect(merged.edit).toBe(mine);
    expect(merged.search).toBe(b.search);
  });
  it("`{ edit: undefined }` still gives the base one", () => {
    const b = base();
    const merged = mergeLimiters(b, { edit: undefined });
    expect(merged.edit).toBe(b.edit);
  });
  it("no overrides returns base", () => {
    const b = base();
    expect(mergeLimiters(b)).toBe(b);
  });
  it("all 39 keys are present", () => {
    expect(EXPECTED_KEYS).toHaveLength(39);
    expect(Object.keys(mergeLimiters(base(), {})).sort()).toEqual(EXPECTED_KEYS);
    expect(Object.keys(mergeLimiters(base(), { edit: undefined })).sort()).toEqual(EXPECTED_KEYS);
  });
});

describe("tunable limiters", () => {
  it("tunable limiters read the passed siteLimits (default values)", () => {
    const adj = buildAdjustableLimiters(SiteLimits.defaults({ machine: testConfig.machine }));
    expect(adj.edit.currentLimit()).toBe(30);
    expect(adj.upload.currentLimit()).toBe(120);
    expect(adj.tokenRead.currentLimit()).toBe(300);
  });
  it("all 13 keys match the rate* entries of the registry", () => {
    expect(ADJUSTABLE_LIMITER_KEYS).toHaveLength(13);
    const adj = buildAdjustableLimiters(SiteLimits.defaults({ machine: testConfig.machine }));
    const rateKeys = SITE_LIMIT_KEYS.filter(k => k.startsWith("rate"));
    expect(rateKeys).toHaveLength(13);
    expect(Object.keys(adj).sort()).toEqual([...ADJUSTABLE_LIMITER_KEYS].sort());
  });
  it.each(ADJUSTABLE_LIMITER_KEYS)("%s lets exactly 1 000 000 through when the limit says so", name => {
    const adj = buildAdjustableLimiters({ get: () => 1_000_000 } as unknown as SiteLimits);
    // One short of the limit: consumeMany clamps its count to the limit, so the whole limit would pass at any limit.
    expect(adj[name].consumeMany("k", 999_999)).toBe(true);
    expect(adj[name].consume("k")).toBe(true);
    expect(adj[name].consume("k")).toBe(false);
  });
  it("the mapping from limiter name to registry key is pinned one by one (stub siteLimits returns a different value for each key)", () => {
    const stub = { get: (k: SiteLimitKey) => SITE_LIMIT_KEYS.indexOf(k) + 1000 } as unknown as SiteLimits;
    const adj = buildAdjustableLimiters(stub);
    const expected: Record<keyof typeof adj, SiteLimitKey> = {
      tokenRead: "rateTokenRead", tokenWrite: "rateTokenWrite", contentRead: "rateContentRead", edit: "rateEdit", search: "rateSearch",
      upload: "rateUpload", ai: "rateAi", transferExport: "rateTransferExport", transferWrite: "rateTransferWrite", aiChat: "rateAiChat", chatAutoNote: "rateAiChatAutoNotes", chatAutoEdit: "rateAiChatAutoEdits", extractionRetry: "rateExtractionRetry",
    };
    for (const name of ADJUSTABLE_LIMITER_KEYS) {
      expect(adj[name].currentLimit(), name).toBe(SITE_LIMIT_KEYS.indexOf(expected[name]) + 1000);
    }
  });
});
