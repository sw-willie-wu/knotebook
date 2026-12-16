import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AdminAiEmbeddingDto, AdminAiModelDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { chooseOption } from "@/test/ui-select";
import { AiEmbeddingGroup } from "./AiEmbeddingGroup";

const EMB: AdminAiModelDto = {
  id: "66666666-6666-4666-8666-666666666666",
  providerId: "22222222-2222-4222-8222-222222222222",
  modelId: "text-embedding-3-small",
  displayName: "Small embeddings",
  purpose: "embedding",
  isDefault: false,
  enabled: true,
  createdAt: "2026-01-01T00:00:00.000Z",
};
const CHAT: AdminAiModelDto = { ...EMB, id: "77777777-7777-4777-8777-777777777777", modelId: "chat", displayName: "Chat model", purpose: "chat" };

let state: AdminAiEmbeddingDto;
let calls: Array<{ url: string; method: string; body?: string }>;

function json(body: unknown, status = 200): Response {
  return { ok: status < 400, status, json: () => Promise.resolve(body) } as unknown as Response;
}

function renderGroup() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  return render(
    <QueryClientProvider client={client}>
      <AiEmbeddingGroup models={[EMB, CHAT]} />
    </QueryClientProvider>,
  );
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  calls = [];
  state = { activeModelId: null, targetModelId: null, status: "idle", lastError: null, progress: null };
  vi.stubGlobal(
    "fetch",
    vi.fn((url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method ?? "GET", body: init?.body as string | undefined });
      if (init?.method === "PUT") {
        state = { ...state, targetModelId: EMB.id, status: "recomputing", progress: { done: 0, total: 4 } };
        return Promise.resolve(json(state));
      }
      if (init?.method === "POST") {
        state = { ...state, targetModelId: null, status: "idle" };
        return Promise.resolve(json(state));
      }
      return Promise.resolve(json(state));
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

describe("AiEmbeddingGroup", () => {
  it("offers only embedding models, starts a switch, shows progress and can cancel it", async () => {
    renderGroup();
    expect(await screen.findByText("Semantic search is off.")).toBeTruthy();
    await chooseOption(screen.getByRole("combobox", { name: "Embedding model" }), "Small embeddings");
    fireEvent.click(screen.getByRole("button", { name: "Use this model" }));
    await waitFor(() => expect(calls.some((c) => c.method === "PUT" && c.body === JSON.stringify({ modelId: EMB.id }))).toBe(true));
    expect(await screen.findByText("Recomputing with Small embeddings: 0 of 4 notes")).toBeTruthy();
    fireEvent.click(screen.getByRole("button", { name: "Cancel switch" }));
    await waitFor(() => expect(calls.some((c) => c.method === "POST" && c.url.endsWith("/embedding/cancel"))).toBe(true));
  });

  it("shows the last failure and that the previous model stays", async () => {
    state = { activeModelId: EMB.id, targetModelId: null, status: "failed", lastError: "upstream_401", progress: { done: 3, total: 4 } };
    renderGroup();
    expect(await screen.findByText("The last attempt failed (upstream_401). The previous model is still in use.")).toBeTruthy();
    expect(screen.getByText("Active model: Small embeddings")).toBeTruthy();
  });

  it("says how to add a model when there is none", async () => {
    const client = new QueryClient();
    render(
      <QueryClientProvider client={client}>
        <AiEmbeddingGroup models={[CHAT]} />
      </QueryClientProvider>,
    );
    expect(await screen.findByText(/Add a model with "Embedding model" checked/)).toBeTruthy();
  });
});
