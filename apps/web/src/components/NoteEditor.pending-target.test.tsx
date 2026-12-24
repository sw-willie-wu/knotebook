import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as Y from "yjs";
import i18n from "@/i18n";
import { ThemeProvider } from "@/theme";
import { FOLDER_LIST_EMPTY } from "@/test/folder-fixtures";

vi.mock("@/components/file-preview/FilePreviewLayer", () => ({
  FilePreviewLayer: ({ pendingFor }: { container: HTMLElement | null; pendingFor?: string }) => <div data-testid="file-layer" data-pending-for={pendingFor ?? "none"} />,
}));

const { NoteEditor } = await import("./NoteEditor");

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === "/api/folders") return Promise.resolve(new Response(JSON.stringify(FOLDER_LIST_EMPTY), { status: 200, headers: { "Content-Type": "application/json" } }));
      if (url === "/api/ai/actions") return Promise.resolve(new Response(JSON.stringify({ actions: [] }), { status: 200, headers: { "Content-Type": "application/json" } }));
      if (url === "/api/notes") return Promise.resolve(new Response("[]", { status: 200, headers: { "Content-Type": "application/json" } }));
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
}

describe("NoteEditor: a waiting search target", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    stubFetch();
  });
  afterEach(() => vi.unstubAllGlobals());

  it("is handed to the file layer only once this note has synced, after the view rebuilt for editing is in place", async () => {
    const doc = new Y.Doc();
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const editor = (synced: boolean) => (
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <NoteEditor doc={doc} provider={{ awareness: null } as never} editable={synced} synced={synced} user={{ id: "u1", name: "Ann" }} noteId="note-1" />
        </ThemeProvider>
      </QueryClientProvider>
    );
    const view = render(editor(false));
    expect((await screen.findByTestId("file-layer")).dataset.pendingFor).toBe("none");
    view.rerender(editor(true));
    expect(screen.getByTestId("file-layer").dataset.pendingFor).toBe("note-1");
    view.unmount();
    doc.destroy();
  });
});
