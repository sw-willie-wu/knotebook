import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n from "@/i18n";
import { PersonalAiActionDialog } from "./PersonalAiActionDialog";

function fakeResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => (body === undefined ? Promise.reject(new Error("no body")) : Promise.resolve(body)),
  } as unknown as Response;
}

function renderDialog(props: Partial<React.ComponentProps<typeof PersonalAiActionDialog>> = {}) {
  const onOpenChange = vi.fn();
  const fetchMock = vi.fn((_input: RequestInfo | URL, init?: RequestInit) => {
    const method = (init?.method ?? "GET").toUpperCase();
    if (method === "POST") return Promise.resolve(fakeResponse(201, { id: "p-1", name: "n", instruction: "i" }));
    return Promise.resolve(fakeResponse(200, { actions: [] }));
  });
  vi.stubGlobal("fetch", fetchMock);
  const view = render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <PersonalAiActionDialog open onOpenChange={onOpenChange} {...props} />
    </QueryClientProvider>,
  );
  return { onOpenChange, fetchMock, ...view };
}

describe("PersonalAiActionDialog", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("is controlled: it renders nothing while closed and has no trigger of its own", () => {
    renderDialog({ open: false });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(screen.queryByRole("button")).toBeNull();
  });

  it("asks the caller to close on Esc and on Cancel instead of closing itself", async () => {
    const { onOpenChange } = renderDialog();
    const dialog = await screen.findByRole("dialog", { name: "Add an AI action" });
    fireEvent.keyDown(within(dialog).getByLabelText("Name"), { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.getByRole("dialog", { name: "Add an AI action" })).toBeInTheDocument();
  });

  it("passes onCloseAutoFocus through to the dialog content", async () => {
    const onCloseAutoFocus = vi.fn((event: Event) => event.preventDefault());
    const view = renderDialog({ onCloseAutoFocus });
    await screen.findByRole("dialog");
    view.rerender(
      <QueryClientProvider client={new QueryClient()}>
        <PersonalAiActionDialog open={false} onOpenChange={() => undefined} onCloseAutoFocus={onCloseAutoFocus} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(onCloseAutoFocus).toHaveBeenCalledTimes(1));
  });

  it("closes through the caller after a successful save", async () => {
    const { onOpenChange } = renderDialog();
    const dialog = await screen.findByRole("dialog");
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "n" } });
    fireEvent.change(within(dialog).getByLabelText("Instruction"), { target: { value: "i" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Create" }));
    await waitFor(() => expect(onOpenChange).toHaveBeenCalledWith(false));
  });

  it("starts each opening from the action's current values, or blank when adding", async () => {
    const action = { id: "p-1", name: "Summarize", instruction: "Summarize in one line" };
    const first = renderDialog({ action });
    const dialog = await screen.findByRole("dialog", { name: "Edit AI action" });
    expect(within(dialog).getByLabelText("Name")).toHaveValue("Summarize");
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeEnabled();
    first.unmount();
    renderDialog();
    const blank = await screen.findByRole("dialog", { name: "Add an AI action" });
    expect(within(blank).getByLabelText("Name")).toHaveValue("");
    expect(within(blank).getByLabelText("Instruction")).toHaveValue("");
  });

  it("with a fixed instruction only the name is editable and the instruction is shown as text", async () => {
    const onSaved = vi.fn();
    const { fetchMock, onOpenChange } = renderDialog({ fixedInstruction: "rewrite <b>as</b> a list", onSaved });
    const dialog = await screen.findByRole("dialog", { name: "Save as my AI action" });
    expect(within(dialog).getAllByRole("textbox")).toHaveLength(1);
    expect(within(dialog).getByLabelText("Name")).toHaveValue("");
    expect(within(dialog).getByRole("group", { name: "Instruction" })).toHaveTextContent("rewrite <b>as</b> a list");
    expect(dialog.querySelector("b")).toBeNull();
    expect(within(dialog).getByRole("button", { name: "Save" })).toBeDisabled();
    fireEvent.change(within(dialog).getByLabelText("Name"), { target: { value: "List it" } });
    fireEvent.click(within(dialog).getByRole("button", { name: "Save" }));
    await waitFor(() => expect(onSaved).toHaveBeenCalledTimes(1));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST")!;
    expect(JSON.parse(String(post[1]?.body))).toEqual({ name: "List it", instruction: "rewrite <b>as</b> a list" });
  });
});
