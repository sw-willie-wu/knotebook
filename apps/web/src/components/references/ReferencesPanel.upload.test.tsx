import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { createEvent, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import i18n from "@/i18n";
import { ApiFail } from "@/api/client";
import { ReferencesProvider, useReferencesController } from "@/lib/references-context";
import { stubLayoutTier } from "@/test/layout-tier";
import { REF_GROUP, REF_NOTE, json, referencesDto } from "@/test/reference-fixtures";
import { __resetCollapseStateForTests, setCategoryCollapsed } from "./collapse-state";
import { ReferencesPanel } from "./ReferencesPanel";
import { ReferencesSheet } from "./ReferencesSheet";

const upload = vi.hoisted(() => vi.fn());
vi.mock("@/api/references", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/api/references")>()), uploadReferenceFile: upload }));

const file = (name: string, size = 3) => new File([new Uint8Array(size)], name, { type: "application/pdf" });

let client: QueryClient;
let maxUploadBytes: number | undefined;
let world: { space: "group" | "user"; noteOwner: string; storage: { usedBytes: number; quotaBytes: number | null } };

function stubFetch() {
  const fetchMock = vi.fn((input: RequestInfo | URL) => {
    const url = String(input);
    if (url === `/api/notes/${REF_NOTE}/references`) return json(referencesDto(0, world.space === "group" ? { kind: "group", id: REF_GROUP } : { kind: "user", id: world.noteOwner }));
    if (url === `/api/notes/${REF_NOTE}`) return json({ id: REF_NOTE, ownerId: world.noteOwner, groupId: world.space === "group" ? REF_GROUP : null });
    if (url === "/api/auth/me") return json({ id: "u-bob", handle: "bob" });
    if (url === "/api/groups") return json([]);
    if (url === "/api/storage") return json(world.storage);
    if (url === "/api/auth/config") return json({ maxUploadBytes, maxMediaUploadBytes: maxUploadBytes });
    return json({ error: { code: "not_found", message: "Not found" } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function Host({ sheet }: { sheet: boolean }) {
  const value = useReferencesController({ noteId: REF_NOTE, enabled: true });
  return (
    <ReferencesProvider value={value}>
      {value.mode === null ? <button type="button" onClick={value.open}>host-open</button> : sheet ? <ReferencesSheet /> : <ReferencesPanel width={320} onWidthChange={() => {}} />}
    </ReferencesProvider>
  );
}

async function setup(sheet = false) {
  const fetchMock = stubFetch();
  render(
    <QueryClientProvider client={(client = new QueryClient({ defaultOptions: { queries: { retry: false } } }))}>
      <Host sheet={sheet} />
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText("host-open"));
  await screen.findByTestId("references-category-file");
  return fetchMock;
}

const input = () => screen.getByTestId("references-file-input") as HTMLInputElement;
const choose = (files: File[]) => fireEvent.change(input(), { target: { files } });
const dropFiles = (target: Element, files: File[]) => fireEvent.drop(target, { dataTransfer: { types: ["Files"], files } });

beforeEach(async () => {
  window.localStorage.clear();
  __resetCollapseStateForTests();
  stubLayoutTier("docked");
  maxUploadBytes = undefined;
  world = { space: "group", noteOwner: "u-alice", storage: { usedBytes: 0, quotaBytes: null } };
  upload.mockReset();
  upload.mockResolvedValue({});
  await i18n.changeLanguage("en");
});
afterEach(() => vi.unstubAllGlobals());

describe("references panel upload", () => {
  it("the upload button opens a multiple-file picker", async () => {
    await setup();
    const click = vi.spyOn(input(), "click");
    fireEvent.click(screen.getByRole("button", { name: "Upload" }));
    expect(click).toHaveBeenCalledTimes(1);
    expect(input()).toHaveAttribute("multiple");
  });

  it("selecting three files queues three rows; one 415 shows its reason, others finish", async () => {
    upload.mockImplementation(async (_note: string, f: File) => {
      if (f.name === "b.pdf") throw new ApiFail(415, "unsupported_media_type", "no");
      return {};
    });
    await setup();
    choose([file("a.pdf"), file("b.pdf"), file("c.pdf")]);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("b.pdf");
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(3));
    expect(upload.mock.calls.map((c) => (c[1] as File).name)).toEqual(["a.pdf", "b.pdf", "c.pdf"]);
    expect(upload.mock.calls.every((c) => c[0] === REF_NOTE)).toBe(true);
    await waitFor(() => expect(screen.queryByText(/a\.pdf/)).toBeNull());
    expect(screen.queryByText(/c\.pdf/)).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: /Dismiss: b\.pdf/ }));
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("a finished upload refreshes the references list", async () => {
    const fetchMock = await setup();
    const listCalls = () => fetchMock.mock.calls.filter(([u]) => String(u) === `/api/notes/${REF_NOTE}/references`).length;
    expect(listCalls()).toBe(1);
    choose([file("a.pdf")]);
    await waitFor(() => expect(listCalls()).toBe(2));
  });

  it("a 409 reference_limit_reached shows the limit copy in the row", async () => {
    upload.mockRejectedValue(new ApiFail(409, "reference_limit_reached", "english"));
    await setup();
    choose([file("a.pdf")]);
    expect(await screen.findByRole("alert")).toHaveTextContent("This note already has 200 references");
  });

  it("precheck blocks an oversized file without a request", async () => {
    maxUploadBytes = 5;
    await setup();
    choose([file("big.pdf", 50)]);
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent("big.pdf");
    expect(upload).not.toHaveBeenCalled();
  });

  it("dropping on the collapsed Files header expands it and uploads", async () => {
    setCategoryCollapsed("file", true);
    await setup();
    const header = screen.getByRole("button", { name: /^Files/ });
    expect(header).toHaveAttribute("aria-expanded", "false");
    dropFiles(header, [file("a.pdf"), file("b.pdf")]);
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(2));
    expect(header).toHaveAttribute("aria-expanded", "true");
  });

  it("dragover is accepted only for files", async () => {
    await setup();
    const section = screen.getByTestId("references-category-file");
    const withFiles = createEvent.dragOver(section, { dataTransfer: { types: ["Files"] } });
    fireEvent(section, withFiles);
    expect(withFiles.defaultPrevented).toBe(true);
    const text = createEvent.dragOver(section, { dataTransfer: { types: ["text/plain"] } });
    fireEvent(section, text);
    expect(text.defaultPrevented).toBe(false);
    fireEvent.drop(section, { dataTransfer: { types: ["text/plain"], files: [file("x.pdf")] } });
    expect(upload).not.toHaveBeenCalled();
  });

  it("collapsing Files while an upload runs does not abort it", async () => {
    let signal: AbortSignal | undefined;
    let finish!: () => void;
    upload.mockImplementation((_n: string, _f: File, _p: unknown, s: AbortSignal) => {
      signal = s;
      return new Promise((resolve) => {
        finish = () => resolve({});
      });
    });
    await setup();
    choose([file("a.pdf")]);
    await waitFor(() => expect(upload).toHaveBeenCalled());
    fireEvent.click(screen.getByRole("button", { name: /^Files/ }));
    expect(screen.queryByRole("progressbar")).toBeNull();
    expect(signal?.aborted).toBe(false);
    finish();
  });

  it.each([false, true])("opening the change log keeps an in-flight upload (sheet: %s)", async (sheet) => {
    if (sheet) stubLayoutTier("phone");
    let signal: AbortSignal | undefined;
    upload.mockImplementation((_n: string, _f: File, _p: unknown, s: AbortSignal) => {
      signal = s;
      return new Promise(() => {});
    });
    await setup(sheet);
    choose([file("a.pdf")]);
    await waitFor(() => expect(upload).toHaveBeenCalled());
    const log = screen.getByRole("button", { name: "Change log" });
    fireEvent.click(log);
    await screen.findByTestId("reference-log");
    expect(screen.getByTestId("references-file-input").closest("[hidden]")).not.toBeNull();
    fireEvent.click(log);
    expect(signal?.aborted).toBe(false);
    expect(screen.getByText(/a\.pdf/)).toBeInTheDocument();
    expect(upload).toHaveBeenCalledTimes(1);
  });

  it("the phone sheet has no drop handlers", async () => {
    stubLayoutTier("phone");
    await setup(true);
    const section = screen.getByTestId("references-category-file");
    const over = createEvent.dragOver(section, { dataTransfer: { types: ["Files"] } });
    fireEvent(section, over);
    expect(over.defaultPrevented).toBe(false);
    dropFiles(section, [file("a.pdf")]);
    expect(upload).not.toHaveBeenCalled();
    choose([file("a.pdf")]);
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
  });

  it("on someone else's personal note the viewer's own full storage does not block the upload", async () => {
    world = { space: "user", noteOwner: "u-alice", storage: { usedBytes: 10, quotaBytes: 10 } };
    await setup();
    await waitFor(() => expect(screen.getByTestId("references-category-file")).toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 50));
    choose([file("a.pdf", 5)]);
    await waitFor(() => expect(upload).toHaveBeenCalledTimes(1));
  });

  it("on the viewer's own personal note a full storage blocks the upload before any request", async () => {
    world = { space: "user", noteOwner: "u-bob", storage: { usedBytes: 10, quotaBytes: 10 } };
    await setup();
    await waitFor(() => expect(screen.getByTestId("references-category-file")).toBeInTheDocument());
    await new Promise((r) => setTimeout(r, 50));
    choose([file("a.pdf", 5)]);
    expect(await screen.findByRole("alert")).toHaveTextContent("a.pdf");
    expect(upload).not.toHaveBeenCalled();
  });

  it("choosing files while Files is collapsed expands it so a refusal is visible", async () => {
    upload.mockRejectedValue(new ApiFail(415, "unsupported_media_type", "no"));
    setCategoryCollapsed("file", true);
    await setup();
    expect(screen.getByRole("button", { name: /^Files/ })).toHaveAttribute("aria-expanded", "false");
    choose([file("b.pdf")]);
    expect(await screen.findByRole("alert")).toHaveTextContent("b.pdf");
    expect(screen.getByRole("button", { name: /^Files/ })).toHaveAttribute("aria-expanded", "true");
  });

  it("a finished upload also refreshes the space library lists", async () => {
    await setup();
    const invalidate = vi.spyOn(client, "invalidateQueries");
    choose([file("a.pdf")]);
    await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ["space-items"] }));
  });
});
