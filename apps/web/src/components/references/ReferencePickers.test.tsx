import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter } from "react-router";
import type { NoteReferenceDto, NoteReferencesDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { ReferencesProvider, useReferencesController } from "@/lib/references-context";
import { stubLayoutTier } from "@/test/layout-tier";
import { REF_GROUP, REF_NOTE, json } from "@/test/reference-fixtures";
import { __resetCollapseStateForTests } from "./collapse-state";
import { ReferencesPanel } from "./ReferencesPanel";

const fileItem = (id: string, fileName: string) => ({ id, kind: "file" as const, fileName, mime: "application/pdf", size: 2048, createdAt: "2026-01-01T00:00:00Z", createdByHandle: "alice", canDelete: true });
const linkItem = (id: string, url: string, title: string | null) => ({ id, kind: "link" as const, url, title, createdAt: "2026-01-01T00:00:00Z", createdByHandle: "alice", canDelete: true });

interface Server {
  references: NoteReferenceDto[];
  candidates: Array<{ id: string; title: string; path: string; referenced: boolean }>;
  files: ReturnType<typeof fileItem>[];
  links: ReturnType<typeof linkItem>[];
  post?: () => Promise<Response>;
}

function stub(server: Server) {
  const dto: NoteReferencesDto = { references: server.references, canEdit: true, isLibraryMember: true, space: { kind: "group", id: REF_GROUP } };
  const fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (url === `/api/notes/${REF_NOTE}/references` && method === "GET") return json(dto);
    if (url === `/api/notes/${REF_NOTE}/references` && method === "POST") return server.post ? server.post() : json({ references: [] });
    if (url.startsWith(`/api/notes/${REF_NOTE}/references/candidates`)) return json({ notes: server.candidates });
    if (url.startsWith(`/api/spaces/groups/${REF_GROUP}/items?`)) {
      const kind = new URL(url, "http://x").searchParams.get("kind");
      return json({ items: kind === "file" ? server.files : server.links, nextCursor: null });
    }
    return json({ error: { code: "not_found", message: "Not found" } }, 404);
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function Host() {
  const value = useReferencesController({ noteId: REF_NOTE, enabled: true });
  return <ReferencesProvider value={value}>{value.panelOpen ? <ReferencesPanel width={320} onWidthChange={() => {}} /> : <button type="button" onClick={value.open}>host-open</button>}</ReferencesProvider>;
}

async function setup(server: Partial<Server> = {}) {
  const fetchMock = stub({ references: [], candidates: [], files: [], links: [], ...server });
  render(
    <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
      <MemoryRouter>
        <Host />
      </MemoryRouter>
    </QueryClientProvider>,
  );
  fireEvent.click(screen.getByText("host-open"));
  await screen.findByTestId("references-panel");
  return fetchMock;
}

const posts = (fetchMock: ReturnType<typeof stub>) =>
  fetchMock.mock.calls.filter(([url, init]) => String(url) === `/api/notes/${REF_NOTE}/references` && init?.method === "POST");

beforeEach(async () => {
  window.localStorage.clear();
  __resetCollapseStateForTests();
  stubLayoutTier("docked");
  await i18n.changeLanguage("zh-TW");
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("reference pickers", () => {
  it("panel buttons open the note picker and the library picker for the note's group space", async () => {
    const fetchMock = await setup({
      candidates: [{ id: "n1", title: "Alpha", path: "/@alice/a", referenced: false }],
      files: [fileItem("f1", "plan.pdf")],
      links: [linkItem("l1", "https://example.com/", "Example")],
    });
    fireEvent.click(await screen.findByRole("button", { name: "選取本空間的筆記" }));
    expect(await screen.findByText("Alpha")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    const [filePick, linkPick] = screen.getAllByRole("button", { name: "從空間資料庫選取" });
    fireEvent.click(filePick!);
    expect(await screen.findByText("plan.pdf")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).startsWith(`/api/spaces/groups/${REF_GROUP}/items?`) && String(u).includes("kind=file"))).toBe(true);
    fireEvent.click(screen.getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(linkPick!);
    expect(await screen.findByText("Example")).toBeInTheDocument();
    expect(fetchMock.mock.calls.some(([u]) => String(u).includes("kind=link"))).toBe(true);
  });

  it("multi-select posts one batch with all picked targets", async () => {
    const fetchMock = await setup({
      candidates: [
        { id: "n1", title: "Alpha", path: "/@alice/a", referenced: false },
        { id: "n2", title: "Beta", path: "/@alice/b", referenced: false },
        { id: "n3", title: "Gamma", path: "/@alice/c", referenced: false },
      ],
    });
    fireEvent.click(await screen.findByRole("button", { name: "選取本空間的筆記" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Alpha");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Alpha/ }));
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Gamma/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "加入（2）" }));
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(JSON.parse(String(posts(fetchMock)[0]![1]?.body))).toEqual({
      targets: [
        { kind: "note", noteId: "n1" },
        { kind: "note", noteId: "n3" },
      ],
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("library picks post item targets", async () => {
    const fetchMock = await setup({ files: [fileItem("f1", "plan.pdf"), fileItem("f2", "b.pdf")] });
    fireEvent.click((await screen.findAllByRole("button", { name: "從空間資料庫選取" }))[0]!);
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("plan.pdf");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /b\.pdf/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "加入（1）" }));
    await waitFor(() => expect(posts(fetchMock)).toHaveLength(1));
    expect(JSON.parse(String(posts(fetchMock)[0]![1]?.body))).toEqual({ targets: [{ kind: "item", itemId: "f2" }] });
  });

  it("already referenced items are shown as added and can't be picked", async () => {
    await setup({
      references: [{ id: "r1", kind: "file", accessible: true, itemId: "f1", fileName: "plan.pdf", mime: "application/pdf", size: 1 }],
      candidates: [{ id: "n1", title: "Alpha", path: "/@alice/a", referenced: true }],
      files: [fileItem("f1", "plan.pdf"), fileItem("f2", "b.pdf")],
    });
    fireEvent.click(await screen.findByRole("button", { name: "選取本空間的筆記" }));
    let dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Alpha");
    expect(within(dialog).getByText("已加入")).toBeInTheDocument();
    expect(within(dialog).getByRole("checkbox", { name: /Alpha/ })).toBeDisabled();
    expect(within(dialog).getByRole("button", { name: "加入（0）" })).toBeDisabled();
    fireEvent.click(within(dialog).getByRole("button", { name: "取消" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    fireEvent.click(screen.getAllByRole("button", { name: "從空間資料庫選取" })[0]!);
    dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("b.pdf");
    expect(within(dialog).getByRole("checkbox", { name: /plan\.pdf/ })).toBeDisabled();
    expect(within(dialog).getByRole("checkbox", { name: /b\.pdf/ })).toBeEnabled();
  });

  it("404 from the batch (a target became unreadable) shows an error and keeps the dialog open", async () => {
    await setup({
      candidates: [{ id: "n1", title: "Alpha", path: "/@alice/a", referenced: false }],
      post: () => json({ error: { code: "not_found", message: "Not found" } }, 404),
    });
    fireEvent.click(await screen.findByRole("button", { name: "選取本空間的筆記" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Alpha");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Alpha/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "加入（1）" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("有項目已無法讀取");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("409 reference_limit_reached shows the limit message", async () => {
    await setup({
      candidates: [{ id: "n1", title: "Alpha", path: "/@alice/a", referenced: false }],
      post: () => json({ error: { code: "reference_limit_reached", message: "english" } }, 409),
    });
    fireEvent.click(await screen.findByRole("button", { name: "選取本空間的筆記" }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("Alpha");
    fireEvent.click(within(dialog).getByRole("checkbox", { name: /Alpha/ }));
    fireEvent.click(within(dialog).getByRole("button", { name: "加入（1）" }));
    expect(await within(dialog).findByRole("alert")).toHaveTextContent("這篇已有 200 筆參考");
    expect(screen.getByRole("dialog")).toBeInTheDocument();
  });

  it("the search box queries after a 250ms pause", async () => {
    const fetchMock = await setup({ candidates: [{ id: "n1", title: "Alpha", path: "/@alice/a", referenced: false }] });
    fireEvent.click(await screen.findByRole("button", { name: "選取本空間的筆記" }));
    await screen.findByText("Alpha");
    const candidateCalls = () => fetchMock.mock.calls.map(([u]) => String(u)).filter((u) => u.includes("/candidates"));
    expect(candidateCalls()).toEqual([`/api/notes/${REF_NOTE}/references/candidates`]);
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "al" } });
    fireEvent.change(screen.getByRole("searchbox"), { target: { value: "alp" } });
    expect(candidateCalls()).toHaveLength(1);
    await waitFor(() => expect(candidateCalls()).toHaveLength(2));
    expect(candidateCalls()[1]).toBe(`/api/notes/${REF_NOTE}/references/candidates?q=alp`);
  });
});
