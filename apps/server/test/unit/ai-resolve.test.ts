import { describe, it, expect } from "vitest";
import type { AiProviderRow } from "../../src/ai/runtime.js";
import { resolveActionModel, resolveChatModel, type AiModelRow, type AiSnapshot } from "../../src/ai/resolve.js";

function provider(overrides: Partial<AiProviderRow> = {}): AiProviderRow {
  return {
    id: "provider-1",
    name: "Test Provider",
    type: "openai_compatible",
    baseUrl: "https://api.example.com",
    apiKeyEncrypted: null,
    enabled: true,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    ...overrides,
  };
}

function model(overrides: Partial<AiModelRow> = {}): AiModelRow {
  return {
    id: "model-1",
    providerId: "provider-1",
    modelId: "gpt-test",
    displayName: "Test Model",
    purpose: "chat",
    isDefault: false,
    enabled: true,
    createdAt: new Date("2026-01-01T00:00:00Z"),
    toolCheck: null,
    toolCheckAt: null,
    toolCheckFingerprint: null,
    contextTokens: null,
    ...overrides,
  };
}

function snapshot(models: AiModelRow[], providers: AiProviderRow[]): AiSnapshot {
  return { models, providers };
}

describe("resolveActionModel (in-memory decision)", () => {
  it("usable bound model -> returned directly, other candidates not considered", () => {
    const bound = model({ id: "m-bound", providerId: "provider-1" });
    // The isDefault entry is deliberately ordered first: if the helper also ran a usable bound model through the fallback
    // ordering, this test would catch it (bound must be returned directly, never sorted).
    const other = model({ id: "m-other", providerId: "provider-1", isDefault: true });
    const snap = snapshot([bound, other], [provider()]);
    const result = resolveActionModel({ modelId: "m-bound" }, snap);
    expect(result?.model.id).toBe("m-bound");
    expect(result?.provider.id).toBe("provider-1");
  });

  it("bound model exists but is disabled -> falls back to another usable chat model", () => {
    const bound = model({ id: "m-bound", enabled: false });
    const fallback = model({ id: "m-fallback" });
    const snap = snapshot([bound, fallback], [provider()]);
    const result = resolveActionModel({ modelId: "m-bound" }, snap);
    expect(result?.model.id).toBe("m-fallback");
  });

  it("bound model missing (e.g. deleted, dangling modelId) -> falls back", () => {
    const fallback = model({ id: "m-fallback" });
    const snap = snapshot([fallback], [provider()]);
    const result = resolveActionModel({ modelId: "no-such-model" }, snap);
    expect(result?.model.id).toBe("m-fallback");
  });

  it("fallback: prefers isDefault among candidates (even with a later createdAt)", () => {
    const early = model({ id: "m-early", createdAt: new Date("2026-01-01T00:00:00Z") });
    const preferredDefault = model({ id: "m-default", isDefault: true, createdAt: new Date("2026-06-01T00:00:00Z") });
    const snap = snapshot([early, preferredDefault], [provider()]);
    const result = resolveActionModel({ modelId: null }, snap);
    expect(result?.model.id).toBe("m-default");
  });

  it("fallback: no default -> earliest createdAt wins", () => {
    const later = model({ id: "m-later", createdAt: new Date("2026-06-01T00:00:00Z") });
    const earlier = model({ id: "m-earlier", createdAt: new Date("2026-01-01T00:00:00Z") });
    const snap = snapshot([later, earlier], [provider()]);
    const result = resolveActionModel({ modelId: null }, snap);
    expect(result?.model.id).toBe("m-earlier");
  });

  it("all disabled (the model itself or its provider) -> null", () => {
    const disabledModel = model({ id: "m-1", enabled: false });
    const okModelBadProvider = model({ id: "m-2", providerId: "provider-2" });
    const snap = snapshot([disabledModel, okModelBadProvider], [provider(), provider({ id: "provider-2", enabled: false })]);
    const result = resolveActionModel({ modelId: null }, snap);
    expect(result).toBeNull();
  });

  it("disabled provider makes its model unusable (also for the bound model, which then falls back)", () => {
    const boundOnDisabledProvider = model({ id: "m-bound", providerId: "provider-2" });
    const fallback = model({ id: "m-fallback", providerId: "provider-1" });
    const snap = snapshot([boundOnDisabledProvider, fallback], [provider(), provider({ id: "provider-2", enabled: false })]);
    const result = resolveActionModel({ modelId: "m-bound" }, snap);
    expect(result?.model.id).toBe("m-fallback");
  });

  it("fallback candidates consider only purpose='chat'; non-chat models are excluded", () => {
    const embedding = model({ id: "m-embed", purpose: "embedding", isDefault: true });
    const chat = model({ id: "m-chat", purpose: "chat" });
    const snap = snapshot([embedding, chat], [provider()]);
    const result = resolveActionModel({ modelId: null }, snap);
    expect(result?.model.id).toBe("m-chat");
  });

  it("returned provider matches model.providerId (guards against mixing sources)", () => {
    const m = model({ id: "m-1", providerId: "provider-9" });
    const snap = snapshot([m], [provider({ id: "provider-9" })]);
    const result = resolveActionModel({ modelId: null }, snap);
    expect(result?.provider.id).toBe(result?.model.providerId);
  });
});

// sha256 of JSON ["openai_compatible","<base URL>","<model id>","none"], computed outside the code under test.
const FP_MATCHING = "e0a23fa948955f3febea4fceef292135c84e97219ab53c7aa3f1309891a4097a";
const FP_OTHER_BASE_URL = "53aba83550b5bebefb4b35139dec99ed0eefeb6d96524cce76ac725e7e8ca133";
const checkedModel = (overrides: Partial<AiModelRow> = {}) =>
  model({ toolCheck: "supported", toolCheckAt: new Date("2026-02-01T00:00:00Z"), toolCheckFingerprint: FP_MATCHING, ...overrides });

describe("resolveChatModel", () => {
  it("a checked OpenAI-compatible model with a matching fingerprint is chosen, with its own provider", () => {
    const result = resolveChatModel(snapshot([checkedModel({ id: "m-1" })], [provider()]));
    expect(result).toMatchObject({ ok: true, model: { id: "m-1" }, provider: { id: "provider-1" } });
  });

  it("no usable chat model (none, disabled, embedding only, disabled provider) -> no_model", () => {
    expect(resolveChatModel(snapshot([], [provider()]))).toEqual({ ok: false, reason: "no_model" });
    const snap = snapshot(
      [checkedModel({ id: "m-off", enabled: false }), checkedModel({ id: "m-embed", purpose: "embedding" }), checkedModel({ id: "m-p2", providerId: "provider-2" })],
      [provider(), provider({ id: "provider-2", enabled: false })]
    );
    expect(resolveChatModel(snap)).toEqual({ ok: false, reason: "no_model" });
  });

  it("only Anthropic models usable -> anthropic_only, even if one is marked checked", () => {
    const snap = snapshot([checkedModel({ id: "m-a", providerId: "provider-a" })], [provider({ id: "provider-a", type: "anthropic" })]);
    expect(resolveChatModel(snap)).toEqual({ ok: false, reason: "anthropic_only" });
  });

  it.each([
    ["never checked", { toolCheck: null, toolCheckAt: null, toolCheckFingerprint: null }],
    ["unsupported", { toolCheck: "unsupported" }],
    ["inconclusive", { toolCheck: "inconclusive" }],
    ["checked against another base URL", { toolCheckFingerprint: FP_OTHER_BASE_URL }],
    ["checked under another model id", { modelId: "other-model" }],
  ] as const)("an OpenAI-compatible model that is %s -> not_checked", (_what, over) => {
    expect(resolveChatModel(snapshot([checkedModel(over)], [provider()]))).toEqual({ ok: false, reason: "not_checked" });
  });

  it("a checked model on a disabled provider, or disabled itself, doesn't count", () => {
    const snap = snapshot(
      [checkedModel({ id: "m-off", enabled: false }), checkedModel({ id: "m-p2", providerId: "provider-2" }), model({ id: "m-unchecked" })],
      [provider(), provider({ id: "provider-2", enabled: false })]
    );
    expect(resolveChatModel(snap)).toEqual({ ok: false, reason: "not_checked" });
  });

  it("an Anthropic default doesn't hide a checked OpenAI-compatible model", () => {
    const snap = snapshot(
      [checkedModel({ id: "m-a", providerId: "provider-a", isDefault: true }), checkedModel({ id: "m-o" })],
      [provider(), provider({ id: "provider-a", type: "anthropic" })]
    );
    expect(resolveChatModel(snap)).toMatchObject({ ok: true, model: { id: "m-o" } });
  });

  it("among checked models: isDefault first, then the earliest createdAt, then the smaller id; unchecked ones never win", () => {
    const unchecked = model({ id: "m-0", isDefault: true });
    const def = checkedModel({ id: "m-z", isDefault: true, createdAt: new Date("2026-06-01T00:00:00Z") });
    const early = checkedModel({ id: "m-y", createdAt: new Date("2026-01-01T00:00:00Z") });
    expect(resolveChatModel(snapshot([unchecked, early, def], [provider()]))).toMatchObject({ ok: true, model: { id: "m-z" } });
    const later = checkedModel({ id: "m-x", createdAt: new Date("2026-03-01T00:00:00Z") });
    expect(resolveChatModel(snapshot([later, early], [provider()]))).toMatchObject({ ok: true, model: { id: "m-y" } });
    const b = checkedModel({ id: "m-b" });
    const a = checkedModel({ id: "m-a" });
    expect(resolveChatModel(snapshot([b, a], [provider()]))).toMatchObject({ ok: true, model: { id: "m-a" } });
  });
});
