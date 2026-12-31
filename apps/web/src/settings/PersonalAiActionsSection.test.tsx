import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { AiActionDto, PersonalAiActionDto, UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { personalAiActionsKey } from "@/api/personalAiActions";
import { dismissAllToasts, Toaster } from "@/components/ui/toast";
import { PersonalAiActionsSection } from "./PersonalAiActionsSection";

const ME: UserDto = {
  id: "u-alice", email: "alice@example.com", handle: "alice", displayName: "Alice",
  isAdmin: false, mustChangePassword: false, hasPassword: true, autoVersions: true, noteHeaderButtons: ["favorite", "width"], avatar: null,
};
const INSTRUCT: AiActionDto = { id: "i-1", name: "Instruct", applyMode: "preview", kind: "instruct" };
const REWRITE: AiActionDto = { id: "q-1", name: "Rewrite", applyMode: "direct", kind: "quick" };

const SUMMARIZE: PersonalAiActionDto = { id: "p-1", name: "Summarize", instruction: "Summarize in one line" };
const TRANSLATE: PersonalAiActionDto = { id: "p-2", name: "Translate", instruction: "Translate to French\nKeep the tone" };
const SHORTEN: PersonalAiActionDto = { id: "p-3", name: "Shorten", instruction: "Cut it to half the length" };

type Call = { method: string; url: string; body: unknown };

function fakeResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => (body === undefined ? Promise.reject(new Error("no body")) : Promise.resolve(body)),
  } as unknown as Response;
}

function fail(status: number, code: string): Response {
  return fakeResponse(status, { error: { code, message: "server english text" } });
}

interface Server {
  list: PersonalAiActionDto[];
  siteActions: AiActionDto[] | "pending" | "error";
  personalGet?: (call: number) => Response | Promise<Response> | null;
  write?: (call: Call) => Response | Promise<Response> | null;
}

function setup(initial: PersonalAiActionDto[], overrides: Partial<Omit<Server, "list">> = {}) {
  const server: Server = { list: initial, siteActions: [REWRITE, INSTRUCT], ...overrides };
  const calls: Call[] = [];
  let personalGets = 0;
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = (init?.method ?? "GET").toUpperCase();
    const body = typeof init?.body === "string" ? (JSON.parse(init.body) as unknown) : undefined;
    calls.push({ method, url, body });
    if (url === "/api/auth/me") return Promise.resolve(fakeResponse(200, ME));
    if (url === "/api/ai/actions") {
      if (server.siteActions === "pending") return new Promise<Response>(() => undefined);
      if (server.siteActions === "error") return Promise.resolve(fail(500, "internal"));
      return Promise.resolve(fakeResponse(200, { actions: server.siteActions }));
    }
    if (url === "/api/ai/personal-actions" && method === "GET") {
      personalGets += 1;
      const custom = server.personalGet?.(personalGets);
      if (custom) return Promise.resolve(custom);
      return Promise.resolve(fakeResponse(200, { actions: server.list }));
    }
    const custom = server.write?.({ method, url, body });
    if (custom) return Promise.resolve(custom);
    if (method === "POST" && url === "/api/ai/personal-actions") {
      const created = { id: `p-new-${server.list.length}`, ...(body as { name: string; instruction: string }) };
      server.list = [...server.list, created];
      return Promise.resolve(fakeResponse(201, created));
    }
    if (method === "PATCH" && url.startsWith("/api/ai/personal-actions/")) {
      const id = url.slice("/api/ai/personal-actions/".length);
      server.list = server.list.map((item) => (item.id === id ? { ...item, ...(body as object) } : item));
      return Promise.resolve(fakeResponse(200, server.list.find((item) => item.id === id)));
    }
    if (method === "DELETE" && url.startsWith("/api/ai/personal-actions/")) {
      const id = url.slice("/api/ai/personal-actions/".length);
      server.list = server.list.filter((item) => item.id !== id);
      return Promise.resolve(fakeResponse(204));
    }
    if (method === "PUT" && url === "/api/ai/personal-actions/order") {
      const ids = (body as { ids: string[] }).ids;
      server.list = ids.map((id) => server.list.find((item) => item.id === id)!);
      return Promise.resolve(fakeResponse(200, { actions: server.list }));
    }
    throw new Error(`unexpected fetch: ${method} ${url}`);
  });
  vi.stubGlobal("fetch", fetchMock);
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false }, mutations: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <PersonalAiActionsSection />
      <Toaster />
    </QueryClientProvider>,
  );
  const writes = () => calls.filter((call) => call.method !== "GET");
  const listGets = () => calls.filter((call) => call.method === "GET" && call.url === "/api/ai/personal-actions");
  return { server, calls, writes, listGets, queryClient };
}

async function row(name: string): Promise<HTMLElement> {
  return screen.findByRole("row", { name });
}

async function openAdd(): Promise<HTMLElement> {
  fireEvent.click(await screen.findByRole("button", { name: "Add action" }));
  return screen.findByRole("dialog", { name: "Add an AI action" });
}

function fill(dialog: HTMLElement, name: string, instruction: string): void {
  fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: name } });
  fireEvent.change(within(dialog).getByLabelText("Instruction"), { target: { value: instruction } });
}

const NFC_EXPANDING = "\u0958";

describe("PersonalAiActionsSection", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    dismissAllToasts();
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("lists the actions with a one-line instruction preview", async () => {
    setup([SUMMARIZE, TRANSLATE]);
    const summarize = await row("Summarize");
    expect(within(summarize).getByText("Summarize in one line")).toBeInTheDocument();
    const translate = await row("Translate");
    expect(within(translate).getByText("Translate to French Keep the tone")).toBeInTheDocument();
    expect(screen.getByRole("heading", { level: 1, name: "My AI actions" })).toBeInTheDocument();
    expect(screen.getByText("2 of 20 saved")).toBeInTheDocument();
    expect(screen.getByText(/sent to the AI service your site admin set up/)).toBeInTheDocument();
  });

  it("keys the list on the signed-in user", async () => {
    const { queryClient } = setup([SUMMARIZE]);
    await row("Summarize");
    expect(queryClient.getQueryData(personalAiActionsKey(ME.id))).toEqual([SUMMARIZE]);
    expect(queryClient.getQueryData(["personal-ai-actions"])).toBeUndefined();
  });

  it("shows the empty text when there are no actions", async () => {
    setup([]);
    expect(await screen.findByText("No saved actions yet.")).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
    expect(screen.getByRole("button", { name: "Add action" })).toBeEnabled();
  });

  it("shows the load error and Try again refetches", async () => {
    const { listGets } = setup([SUMMARIZE], { personalGet: (call) => (call === 1 ? fail(500, "internal") : null) });
    expect(await screen.findByText("Couldn't load your actions.")).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Add action" })).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Try again" }));
    await row("Summarize");
    expect(listGets()).toHaveLength(2);
    expect(screen.queryByText("Couldn't load your actions.")).toBeNull();
  });

  it("a failed load never shows a list cached for the same user", async () => {
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(personalAiActionsKey(ME.id), [SUMMARIZE]);
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/auth/me") return Promise.resolve(fakeResponse(200, ME));
      if (url === "/api/ai/actions") return Promise.resolve(fakeResponse(200, { actions: [INSTRUCT] }));
      return Promise.resolve(fail(500, "internal"));
    });
    vi.stubGlobal("fetch", fetchMock);
    queryClient.setQueryData(["me"], ME);
    render(
      <QueryClientProvider client={queryClient}>
        <PersonalAiActionsSection />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("Couldn't load your actions.")).toBeInTheDocument();
    expect(screen.queryByText("Summarize")).toBeNull();
  });

  it("another account's cached list is never shown", async () => {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    client.setQueryData(personalAiActionsKey("u-bob"), [{ id: "b-1", name: "Bobs secret", instruction: "secret" }]);
    vi.stubGlobal(
      "fetch",
      vi.fn((input: RequestInfo | URL) => {
        const url = String(input);
        if (url === "/api/auth/me") return Promise.resolve(fakeResponse(200, ME));
        if (url === "/api/ai/actions") return Promise.resolve(fakeResponse(200, { actions: [INSTRUCT] }));
        return Promise.resolve(fakeResponse(200, { actions: [] }));
      }),
    );
    render(
      <QueryClientProvider client={client}>
        <PersonalAiActionsSection />
      </QueryClientProvider>,
    );
    expect(await screen.findByText("No saved actions yet.")).toBeInTheDocument();
    expect(screen.queryByText("Bobs secret")).toBeNull();
  });

  it("add trims both fields and sends them", async () => {
    const { writes, listGets } = setup([SUMMARIZE]);
    await row("Summarize");
    const dialog = await openAdd();
    fill(dialog, "  Fix typos  ", "  Fix the typos only.\n");
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual({
      method: "POST",
      url: "/api/ai/personal-actions",
      body: { name: "Fix typos", instruction: "Fix the typos only." },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(await row("Fix typos")).toBeInTheDocument();
    expect(listGets()).toHaveLength(2);
  });

  it("name is NFC-normalised before it is cut to 40", async () => {
    const { writes } = setup([]);
    const dialog = await openAdd();
    const name = within(dialog).getByLabelText("Name");
    fireEvent.change(name, { target: { value: NFC_EXPANDING.repeat(40) } });
    const expected = "\u0915\u093C".repeat(20);
    expect((name as HTMLInputElement).value).toBe(expected);
    expect(Array.from((name as HTMLInputElement).value)).toHaveLength(40);
    fireEvent.change(within(dialog).getByLabelText("Instruction"), { target: { value: "Do it" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect((writes()[0]!.body as { name: string }).name).toBe(expected);
  });

  it("instruction is cut at 500 and not normalised", async () => {
    const { writes } = setup([]);
    const dialog = await openAdd();
    const instruction = within(dialog).getByLabelText("Instruction") as HTMLTextAreaElement;
    fireEvent.change(instruction, { target: { value: "a".repeat(600) } });
    expect(Array.from(instruction.value)).toHaveLength(500);
    fireEvent.change(instruction, { target: { value: NFC_EXPANDING } });
    expect(instruction.value).toBe(NFC_EXPANDING);
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Marks" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect((writes()[0]!.body as { instruction: string }).instruction).toBe(NFC_EXPANDING);
  });

  it("Save is disabled while either trimmed field is empty", async () => {
    setup([]);
    const dialog = await openAdd();
    const create = within(dialog).getByRole("button", { name: "Create" });
    expect(create).toBeDisabled();
    fill(dialog, "Name only", "   ");
    expect(create).toBeDisabled();
    fill(dialog, "   ", "Instruction only");
    expect(create).toBeDisabled();
    fill(dialog, "Both", "Present");
    expect(create).toBeEnabled();
  });

  it("editing prefills both fields and sends both in the PATCH", async () => {
    const { writes } = setup([SUMMARIZE, TRANSLATE]);
    fireEvent.click(within(await row("Summarize")).getByRole("button", { name: "Edit Summarize" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit AI action" });
    expect(within(dialog).getByLabelText("Name")).toHaveValue("Summarize");
    expect(within(dialog).getByLabelText("Instruction")).toHaveValue("Summarize in one line");
    fireEvent.change(within(dialog).getByLabelText("Instruction"), { target: { value: "Summarize in two lines " } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual({
      method: "PATCH",
      url: "/api/ai/personal-actions/p-1",
      body: { name: "Summarize", instruction: "Summarize in two lines" },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("Add is disabled at 20 and the limit text shows", async () => {
    const twenty = Array.from({ length: 20 }, (_, index) => ({ id: `p-${index}`, name: `Action ${index}`, instruction: "x" }));
    setup(twenty);
    await row("Action 0");
    expect(screen.getByRole("button", { name: "Add action" })).toBeDisabled();
    expect(screen.getByText("You can save up to 20 actions. Delete one to add another.")).toBeInTheDocument();
    expect(screen.getByText("20 of 20 saved")).toBeInTheDocument();
  });

  it("closing the add dialog with Esc puts focus back on Add action", async () => {
    setup([SUMMARIZE]);
    await row("Summarize");
    const addButton = screen.getByRole("button", { name: "Add action" });
    const dialog = await openAdd();
    fireEvent.keyDown(within(dialog).getByLabelText("Name"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(addButton).toHaveFocus());
  });

  it("saving the 20th action leaves focus on the limit text, since Add action is now disabled", async () => {
    const nineteen = Array.from({ length: 19 }, (_, index) => ({ id: `p-${index}`, name: `Action ${index}`, instruction: "x" }));
    setup(nineteen);
    await row("Action 0");
    const dialog = await openAdd();
    fill(dialog, "Twentieth", "Last one");
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    const limit = await screen.findByText("You can save up to 20 actions. Delete one to add another.");
    await waitFor(() => expect(limit).toHaveFocus());
  });

  it("both fields count code points, so an emoji or a CJK extension B character counts one", async () => {
    const { writes } = setup([]);
    const dialog = await openAdd();
    const name = within(dialog).getByLabelText("Name") as HTMLInputElement;
    const instruction = within(dialog).getByLabelText("Instruction") as HTMLTextAreaElement;
    fireEvent.change(name, { target: { value: "\u{1F600}".repeat(41) } });
    fireEvent.change(instruction, { target: { value: "\u{20000}".repeat(501) } });
    expect(name.value).toBe("\u{1F600}".repeat(40));
    expect(instruction.value).toBe("\u{20000}".repeat(500));
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]!.body).toEqual({ name: "\u{1F600}".repeat(40), instruction: "\u{20000}".repeat(500) });
  });

  it("closing the edit dialog with Esc puts focus back on that row's edit button", async () => {
    setup([SUMMARIZE, TRANSLATE]);
    const edit = within(await row("Translate")).getByRole("button", { name: "Edit Translate" });
    fireEvent.click(edit);
    const dialog = await screen.findByRole("dialog", { name: "Edit AI action" });
    fireEvent.keyDown(within(dialog).getByLabelText("Name"), { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(edit).toHaveFocus());
  });

  it("delete goes through the confirm dialog", async () => {
    const { writes } = setup([SUMMARIZE, TRANSLATE]);
    fireEvent.click(within(await row("Summarize")).getByRole("button", { name: "Delete Summarize" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete this action?" });
    expect(within(dialog).getByText(/“Summarize” will be removed from your AI box/)).toBeInTheDocument();
    expect(writes()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
    await waitFor(() => expect(writes()).toEqual([{ method: "DELETE", url: "/api/ai/personal-actions/p-1", body: undefined }]));
    await waitFor(() => expect(screen.queryByRole("row", { name: "Summarize" })).toBeNull());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("cancelling the confirm dialog deletes nothing", async () => {
    const { writes } = setup([SUMMARIZE]);
    fireEvent.click(within(await row("Summarize")).getByRole("button", { name: "Delete Summarize" }));
    const dialog = await screen.findByRole("dialog", { name: "Delete this action?" });
    fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(writes()).toHaveLength(0);
  });

  it("the first row cannot move up and the last row cannot move down", async () => {
    setup([SUMMARIZE, TRANSLATE]);
    expect(within(await row("Summarize")).getByRole("button", { name: "Move up Summarize" })).toBeDisabled();
    expect(within(await row("Translate")).getByRole("button", { name: "Move down Translate" })).toBeDisabled();
  });

  it("move up sends the new permutation and the move buttons are disabled while it is pending", async () => {
    let release: (response: Response) => void = () => undefined;
    const held = new Promise<Response>((resolve) => {
      release = resolve;
    });
    const { writes, server } = setup([SUMMARIZE, TRANSLATE, SHORTEN], {
      write: (call) => (call.method === "PUT" ? held : null),
    });
    fireEvent.click(within(await row("Shorten")).getByRole("button", { name: "Move up Shorten" }));
    await waitFor(() => expect(writes()).toHaveLength(1));
    expect(writes()[0]).toEqual({ method: "PUT", url: "/api/ai/personal-actions/order", body: { ids: ["p-1", "p-3", "p-2"] } });
    await waitFor(() => expect(within(screen.getByRole("row", { name: "Summarize" })).getByRole("button", { name: "Move down Summarize" })).toBeDisabled());
    for (const button of screen.getAllByRole("button", { name: /^Move (up|down) / })) expect(button).toBeDisabled();
    server.list = [SUMMARIZE, SHORTEN, TRANSLATE];
    await act(async () => {
      release(fakeResponse(200, { actions: server.list }));
    });
    await waitFor(() => expect(within(screen.getByRole("row", { name: "Shorten" })).getByRole("button", { name: "Move up Shorten" })).toBeEnabled());
    const names = screen.getAllByRole("row").map((r) => within(r).queryByText(/^(Summarize|Shorten|Translate)$/)?.textContent).filter(Boolean);
    expect(names).toEqual(["Summarize", "Shorten", "Translate"]);
  });

  it("a 404 on save shows the gone toast and refetches", async () => {
    const { listGets } = setup([SUMMARIZE], {
      write: (call) => (call.method === "PATCH" ? fail(404, "not_found") : null),
    });
    fireEvent.click(within(await row("Summarize")).getByRole("button", { name: "Edit Summarize" }));
    const dialog = await screen.findByRole("dialog", { name: "Edit AI action" });
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "Renamed" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    expect(await screen.findByText("This action was changed or deleted somewhere else. The list has been refreshed.")).toBeInTheDocument();
    await waitFor(() => expect(screen.queryByRole("dialog", { name: "Edit AI action" })).toBeNull());
    await waitFor(() => expect(listGets()).toHaveLength(2));
  });

  it("a 404 on delete shows the gone toast and refetches", async () => {
    const { listGets } = setup([SUMMARIZE], {
      write: (call) => (call.method === "DELETE" ? fail(404, "not_found") : null),
    });
    fireEvent.click(within(await row("Summarize")).getByRole("button", { name: "Delete Summarize" }));
    fireEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Delete" }));
    expect(await screen.findByText("This action was changed or deleted somewhere else. The list has been refreshed.")).toBeInTheDocument();
    await waitFor(() => expect(listGets()).toHaveLength(2));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("a 409 conflict on reorder shows the conflict toast and refetches", async () => {
    const { listGets } = setup([SUMMARIZE, TRANSLATE], {
      write: (call) => (call.method === "PUT" ? fail(409, "conflict") : null),
    });
    fireEvent.click(within(await row("Translate")).getByRole("button", { name: "Move up Translate" }));
    expect(await screen.findByText("Your actions changed somewhere else. The list has been refreshed.")).toBeInTheDocument();
    await waitFor(() => expect(listGets()).toHaveLength(2));
  });

  it("a 400 on save shows the invalid characters message in the dialog", async () => {
    setup([], { write: (call) => (call.method === "POST" ? fail(400, "invalid_body") : null) });
    const dialog = await openAdd();
    fill(dialog, "Name", "Instruction");
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent(
      "The name or instruction contains characters that can't be saved, such as control characters.",
    );
    expect(screen.getByRole("dialog", { name: "Add an AI action" })).toBeInTheDocument();
  });

  it.each([
    [409, "ai_action_limit", "You've reached the limit of saved AI actions. Delete one before adding another."],
    [409, "ai_action_name_taken", "You already have a saved AI action with that name."],
    [409, "server_busy", "The server is busy. Please try again shortly."],
    [429, "too_many_requests", "Too many requests. Please slow down."],
    [401, "unauthorized", "An unexpected error occurred."],
    [500, "internal", "An unexpected error occurred."],
  ])("the dialog maps %i %s to its own text, never the server's message", async (status, code, text) => {
    setup([], { write: (call) => (call.method === "POST" ? fail(status, code) : null) });
    const dialog = await openAdd();
    fill(dialog, "Name", "Instruction");
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    const alert = await within(dialog).findByRole("alert");
    expect(alert).toHaveTextContent(text);
    expect(alert).not.toHaveTextContent("server english text");
    expect(screen.getByRole("dialog", { name: "Add an AI action" })).toBeInTheDocument();
  });

  it("the two new error codes show their errors.* text in the dialog (zh-TW)", async () => {
    await i18n.changeLanguage("zh-TW");
    try {
      setup([], { write: (call) => (call.method === "POST" ? fail(409, "ai_action_name_taken") : null) });
      fireEvent.click(await screen.findByRole("button", { name: "新增動作" }));
      const dialog = await screen.findByRole("dialog", { name: "新增 AI 動作" });
      fireEvent.change(within(dialog).getByLabelText("名稱"), { target: { value: "x" } });
      fireEvent.change(within(dialog).getByLabelText("指示"), { target: { value: "y" } });
      fireEvent.click(within(dialog).getByRole("button", { name: "建立" }));
      expect(await within(dialog).findByRole("alert")).toHaveTextContent(i18n.t("errors.ai_action_name_taken"));
    } finally {
      await i18n.changeLanguage("en");
    }
  });

  it("a failed reorder with another error shows a generic toast", async () => {
    setup([SUMMARIZE, TRANSLATE], { write: (call) => (call.method === "PUT" ? fail(500, "internal") : null) });
    fireEvent.click(within(await row("Translate")).getByRole("button", { name: "Move up Translate" }));
    expect(await screen.findByText("An unexpected error occurred.")).toBeInTheDocument();
  });

  it.each([
    ["has Instruct", [REWRITE, INSTRUCT] as AiActionDto[] | "pending" | "error", false],
    ["has no Instruct", [REWRITE] as AiActionDto[] | "pending" | "error", true],
    ["is still loading", "pending" as AiActionDto[] | "pending" | "error", false],
    ["failed to load", "error" as AiActionDto[] | "pending" | "error", false],
  ])("the unavailable notice shows only when the loaded site list has no Instruct (site list %s)", async (_name, siteActions, shown) => {
    const { calls } = setup([SUMMARIZE], { siteActions });
    await row("Summarize");
    await waitFor(() => expect(calls.some((call) => call.url === "/api/ai/actions")).toBe(true));
    if (siteActions !== "pending") await new Promise((resolve) => setTimeout(resolve, 50));
    const notice = "You can't use these right now: typing an instruction in the AI box isn't available on this site. Ask your site admin.";
    if (shown) expect(await screen.findByText(notice)).toBeInTheDocument();
    else expect(screen.queryByText(notice)).toBeNull();
    expect(screen.getByRole("button", { name: "Add action" })).toBeEnabled();
  });

  it("a hostile name renders as text", async () => {
    const hostile = "<img src=x onerror=alert(1)>";
    setup([{ id: "p-h", name: hostile, instruction: "<b>bold</b>" }]);
    const hostileRow = await row(hostile);
    expect(within(hostileRow).getByText(hostile)).toBeInTheDocument();
    expect(within(hostileRow).getByText("<b>bold</b>")).toBeInTheDocument();
    expect(document.querySelector("img")).toBeNull();
    expect(hostileRow.querySelector("b")).toBeNull();
    expect(within(hostileRow).getByRole("button", { name: `Edit ${hostile}` })).toBeInTheDocument();
  });
});
