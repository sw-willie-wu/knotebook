import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { ContentSettingsDto, FrameScriptsPolicy, UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { ThemeProvider } from "@/theme";
import { dismissAllToasts, Toaster } from "@/components/ui/toast";
import { AppRoutes } from "@/App";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";

// The Content admin page (`/admin/content`) through the real AppRoutes, like the other site admin pages.

function res(status: number, body?: unknown): Response {
  return { ok: status < 400, status, json: () => (body === undefined ? Promise.reject(new Error("no body")) : Promise.resolve(body)) } as unknown as Response;
}

const ADMIN: UserDto = { id: "u-admin", email: "admin@example.com", handle: "admin", displayName: "Admin", isAdmin: true, mustChangePassword: false, hasPassword: true, autoVersions: true, noteHeaderButtons: ["favorite", "width"], avatar: null };
const AUTH_CONFIG = { providers: [], registration: { enabled: false, providerIds: [] }, passwordLogin: { enabled: true }, autoVersionsEnabled: true };

interface Call {
  method: string;
  url: string;
  body: unknown;
}

interface Stub {
  stored: FrameScriptsPolicy;
  getStatus?: number;
  /** Receives each PATCH; return a status and body, or a promise of one to hold the save open. */
  patch?: (body: ContentSettingsDto) => Promise<Response> | Response;
}

function stubAdmin({ stored, getStatus, patch }: Stub): Call[] {
  const calls: Call[] = [];
  let current = stored;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      const body = init?.body === undefined ? undefined : JSON.parse(String(init.body));
      calls.push({ method, url, body });
      if (url === "/api/auth/me" && method === "GET") return Promise.resolve(res(200, ADMIN));
      if (url === "/api/auth/config" && method === "GET") return Promise.resolve(res(200, AUTH_CONFIG));
      if (url === "/api/groups" && method === "GET") return Promise.resolve(res(200, []));
      if (url === "/api/folders") return Promise.resolve(new Response(JSON.stringify(FOLDER_LIST_EMPTY), { status: 200, headers: { "Content-Type": "application/json" } }));
      if (url === "/api/notes" && method === "GET") return Promise.resolve(res(200, []));
      if (url === "/api/admin/content-settings" && method === "GET") {
        if (getStatus !== undefined && getStatus >= 400) return Promise.resolve(res(getStatus, { error: { code: "internal", message: "Database exploded" } }));
        return Promise.resolve(res(200, { frameScripts: current }));
      }
      if (url === "/api/admin/content-settings" && method === "PATCH") {
        const dto = body as ContentSettingsDto;
        if (patch) return Promise.resolve(patch(dto));
        current = dto.frameScripts;
        return Promise.resolve(res(200, { frameScripts: current }));
      }
      throw new Error(`unexpected fetch: ${method} ${url}`);
    }),
  );
  return calls;
}

function renderAt(path: string) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const renderResult = render(
    <QueryClientProvider client={queryClient}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[path]}>
          <AppRoutes />
        </MemoryRouter>
      </ThemeProvider>
      <Toaster />
    </QueryClientProvider>,
  );
  return { ...renderResult, queryClient };
}

const OPTIONS = {
  off: "Never run",
  members: "Signed-in members can run them",
  everyone: "Visitors of public pages can run them too",
} as const;
const patches = (calls: Call[]) => calls.filter((c) => c.method === "PATCH");
const radio = (name: string) => screen.findByRole("radio", { name });

describe("Content admin page (#695)", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    dismissAllToasts();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it.each(["off", "members", "everyone"] as const)("shows the current value (%s) as the only selected radio", async (stored) => {
    stubAdmin({ stored });
    renderAt("/admin/content");
    const group = await screen.findByRole("radiogroup", { name: "Scripts in HTML frames" });
    const radios = within(group).getAllByRole("radio");
    expect(radios).toHaveLength(3);
    expect(radios.filter((r) => (r as HTMLInputElement).checked).map((r) => (r as HTMLInputElement).value)).toEqual([stored]);
  });

  it("page layout: h1 Content, one group HTML frames, three native radios sharing one name, each option's description is its accessible description", async () => {
    stubAdmin({ stored: "members" });
    renderAt("/admin/content");
    await screen.findByRole("radiogroup", { name: "Scripts in HTML frames" });
    expect(screen.getByRole("heading", { level: 1, name: "Content" })).toBeInTheDocument();
    const content = document.querySelector<HTMLElement>("[data-management-content]")!;
    expect(within(content).getAllByRole("heading", { level: 2 }).map((h) => h.textContent)).toEqual(["HTML frames"]);
    const radios = screen.getAllByRole("radio") as HTMLInputElement[];
    expect(radios.map((r) => r.type)).toEqual(["radio", "radio", "radio"]);
    expect(new Set(radios.map((r) => r.name)).size).toBe(1);
    expect(radios[0]!.name).not.toBe("");
    expect(radios.map((r) => r.value)).toEqual(["off", "members", "everyone"]);
    expect(radios[0]).toHaveAccessibleDescription("Frames show HTML, CSS and SVG only.");
    expect(radios[1]).toHaveAccessibleDescription("A signed-in member can press Run on a frame in a note. Frames on public pages have no Run.");
    expect(radios[2]).toHaveAccessibleDescription("Visitors of a public page can press Run on its frames as well.");
  });

  it("strings in Traditional Chinese", async () => {
    await i18n.changeLanguage("zh-TW");
    stubAdmin({ stored: "off" });
    renderAt("/admin/content");
    const group = await screen.findByRole("radiogroup", { name: i18n.t("admin.content.scriptsLabel") });
    expect(group).toHaveAccessibleName("HTML 區塊裡的程式");
    expect(within(group).getAllByRole("radio").map((r) => r.closest("label")?.querySelector("span span")?.textContent)).toEqual([
      "一律不執行",
      "登入的成員可以執行",
      "公開分享頁的訪客也可以執行",
    ]);
  });

  it("changing saves exactly { frameScripts }, shows the toast, marks ['auth-config'] stale and selects the new value", async () => {
    const calls = stubAdmin({ stored: "members" });
    const { queryClient } = renderAt("/admin/content");
    const off = await radio(OPTIONS.off);
    queryClient.setQueryData(["auth-config"], AUTH_CONFIG);
    expect(queryClient.getQueryState(["auth-config"])?.isInvalidated).toBe(false);
    fireEvent.click(off);
    expect(await screen.findByText("Content settings saved")).toBeInTheDocument();
    expect(patches(calls)).toEqual([{ method: "PATCH", url: "/api/admin/content-settings", body: { frameScripts: "off" } }]);
    await waitFor(() => expect(queryClient.getQueryState(["auth-config"])?.isInvalidated).toBe(true));
    expect(screen.getByRole("radio", { name: OPTIONS.off })).toBeChecked();
    expect(screen.getByRole("radio", { name: OPTIONS.members })).not.toBeChecked();
  });

  it("choosing the stored value again sends nothing", async () => {
    const calls = stubAdmin({ stored: "members" });
    renderAt("/admin/content");
    fireEvent.click(await radio(OPTIONS.members));
    await Promise.resolve();
    expect(patches(calls)).toEqual([]);
  });

  it("save failure restores the stored value and shows a translated error, never the server's text", async () => {
    stubAdmin({ stored: "members", patch: () => res(500, { error: { code: "internal", message: "Database exploded" } }) });
    renderAt("/admin/content");
    fireEvent.click(await radio(OPTIONS.everyone));
    expect(await screen.findByText(i18n.t("errors.internal"))).toBeInTheDocument();
    expect(screen.queryByText(/Database exploded/)).not.toBeInTheDocument();
    expect(screen.queryByText("Content settings saved")).not.toBeInTheDocument();
    expect(screen.getByRole("radio", { name: OPTIONS.members })).toBeChecked();
    expect(screen.getByRole("radio", { name: OPTIONS.everyone })).not.toBeChecked();
  });

  it("an unknown error code falls back to the generic translated text", async () => {
    stubAdmin({ stored: "members", patch: () => res(500, { error: { code: "no_such_code", message: "Raw English detail" } }) });
    renderAt("/admin/content");
    fireEvent.click(await radio(OPTIONS.off));
    expect(await screen.findByText(i18n.t("errors.fallback"))).toBeInTheDocument();
    expect(screen.queryByText(/Raw English detail/)).not.toBeInTheDocument();
  });

  it("a known error code uses its translation (403 forbidden)", async () => {
    stubAdmin({ stored: "members", patch: () => res(403, { error: { code: "forbidden", message: "Admins only, sorry" } }) });
    renderAt("/admin/content");
    fireEvent.click(await radio(OPTIONS.off));
    expect(await screen.findByText(i18n.t("errors.forbidden"))).toBeInTheDocument();
    expect(screen.queryByText(/Admins only/)).not.toBeInTheDocument();
  });

  it("while a save is in flight the group is busy, the pending choice shows, and another change sends nothing", async () => {
    let release: (r: Response) => void = () => {};
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const calls = stubAdmin({ stored: "members", patch: () => held });
    renderAt("/admin/content");
    fireEvent.click(await radio(OPTIONS.off));
    await waitFor(() => expect(screen.getByRole("radiogroup", { name: "Scripts in HTML frames" })).toHaveAttribute("aria-busy", "true"));
    expect(screen.getByRole("radio", { name: OPTIONS.off })).toBeChecked();
    fireEvent.click(screen.getByRole("radio", { name: OPTIONS.everyone }));
    expect(screen.getByRole("radio", { name: OPTIONS.off })).toBeChecked();
    expect(patches(calls)).toHaveLength(1);
    release(res(200, { frameScripts: "off" }));
    expect(await screen.findByText("Content settings saved")).toBeInTheDocument();
    expect(screen.getByRole("radiogroup", { name: "Scripts in HTML frames" })).not.toHaveAttribute("aria-busy", "true");
    expect(patches(calls)).toHaveLength(1);
  });

  it("only the shown choice is in the tab order: the stored value, the pending one while saving, the stored one again after a failed save", async () => {
    let release: (r: Response) => void = () => {};
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    stubAdmin({ stored: "members", patch: () => held });
    renderAt("/admin/content");
    await radio(OPTIONS.members);
    const tabIndexes = () => (screen.getAllByRole("radio") as HTMLInputElement[]).map((r) => [r.value, r.tabIndex]);
    expect(tabIndexes()).toEqual([["off", -1], ["members", 0], ["everyone", -1]]);
    fireEvent.click(screen.getByRole("radio", { name: OPTIONS.everyone }));
    await waitFor(() => expect(screen.getByRole("radiogroup", { name: "Scripts in HTML frames" })).toHaveAttribute("aria-busy", "true"));
    expect(tabIndexes()).toEqual([["off", -1], ["members", -1], ["everyone", 0]]);
    release(res(500, { error: { code: "internal", message: "Database exploded" } }));
    expect(await screen.findByText(i18n.t("errors.internal"))).toBeInTheDocument();
    expect(tabIndexes()).toEqual([["off", -1], ["members", 0], ["everyone", -1]]);
  });

  it("while loading there are no radios", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/auth/me") return Promise.resolve(res(200, ADMIN));
        if (url === "/api/admin/content-settings") return new Promise<Response>(() => {});
        if (url === "/api/folders") return Promise.resolve(new Response(JSON.stringify(FOLDER_LIST_EMPTY), { status: 200, headers: { "Content-Type": "application/json" } }));
        if (url === "/api/auth/config") return Promise.resolve(res(200, AUTH_CONFIG));
        return Promise.resolve(res(200, []));
      }),
    );
    renderAt("/admin/content");
    expect(await screen.findByText("Loading…")).toBeInTheDocument();
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
  });

  it("a failed load shows the translated load error and no radios", async () => {
    stubAdmin({ stored: "members", getStatus: 500 });
    renderAt("/admin/content");
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(i18n.t("errors.internal"));
    expect(alert).not.toHaveTextContent("Database exploded");
    expect(screen.queryAllByRole("radio")).toHaveLength(0);
  });
});
