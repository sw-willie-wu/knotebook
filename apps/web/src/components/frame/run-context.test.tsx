import { useContext } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import { MemoryRouter } from "react-router";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import * as Y from "yjs";
import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYXmlFragment } from "@blocknote/core/yjs";
import { YDOC_FRAGMENT, type AuthConfigDto, type FrameScriptsPolicy } from "@knotebook/shared";
import type { SandboxFrameOptions } from "@/lib/sandbox-frame";

// The real element needs a browser to load /frame-host; this fake answers like a host that served the requested mode.
vi.mock("@/lib/sandbox-frame", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sandbox-frame")>();
  return {
    ...actual,
    mountSandboxFrame: vi.fn((_container: HTMLElement, options: SandboxFrameOptions) => {
      let live = true;
      options.onState("loading", options.mode);
      queueMicrotask(() => {
        if (live) options.onState("shown", options.mode);
      });
      return {
        destroy: () => {
          live = false;
        },
      };
    }),
  };
});

const i18n = (await import("@/i18n")).default;
const { noteSchema } = await import("@/collab/schema");
const { ThemeProvider } = await import("@/theme");
const { NoteEditor } = await import("@/components/NoteEditor");
const { PublicNoteEditor } = await import("@/components/PublicNoteEditor");
const { FrameRunContext } = await import("./context");

const SCRIPT = "<p id=out>static</p><script>out.textContent='ran'</script>";

function frameDoc(): Y.Doc {
  const doc = new Y.Doc();
  blocksToYXmlFragment(
    BlockNoteEditor.create({ schema: noteSchema }),
    [{ id: "fr", type: "frame", props: { html: SCRIPT, height: 200 } }] as never,
    doc.getXmlFragment(YDOC_FRAGMENT),
  );
  return doc;
}

function authConfig(frameScripts: FrameScriptsPolicy): AuthConfigDto {
  return { providers: [], registration: { enabled: false, providerIds: [] }, passwordLogin: { enabled: true }, autoVersionsEnabled: true, frameScripts };
}

let configCalls = 0;

function stubFetch(policy: FrameScriptsPolicy) {
  configCalls = 0;
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      const json = (body: unknown, status = 200) => Promise.resolve(new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } }));
      if (url === "/api/auth/config") {
        configCalls += 1;
        return json(authConfig(policy));
      }
      if (url === "/api/ai/actions") return json({ actions: [] });
      if (url === "/api/folders") return json({ folders: [], notes: [] });
      if (url === "/api/notes") return json([]);
      return json({ error: { code: "not_found", message: "not found" } }, 404);
    }),
  );
}

function RunContextProbe({ name }: { name: string }) {
  return <p data-testid={`probe-${name}`}>{useContext(FrameRunContext)}</p>;
}

async function frameBlock(): Promise<HTMLElement> {
  return waitFor(() => {
    const block = document.querySelector<HTMLElement>('[data-content-type="frame"]');
    if (block === null) throw new Error("no frame block yet");
    expect(block.querySelector('[data-state="static"]')).not.toBeNull();
    return block;
  });
}

const RUN = { name: "Run the scripts in this frame" };

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

afterEach(() => vi.unstubAllGlobals());

describe("note page frames run as a member", () => {
  it.each([
    ["members", true],
    ["everyone", true],
    ["off", false],
  ] as const)("with %s the editor's frame offers Run: %s; header, footer and the preview slot (version preview) do not", async (policy, offered) => {
    stubFetch(policy);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <NoteEditor
            doc={frameDoc()}
            provider={{ awareness: null } as never}
            editable={false}
            user={{ id: "u1", name: "Alice" }}
            noteId="note-1"
            headerSlot={<RunContextProbe name="header" />}
            footerSlot={<RunContextProbe name="footer" />}
            previewSlot={<RunContextProbe name="preview" />}
          />
        </ThemeProvider>
      </QueryClientProvider>,
    );
    const block = await frameBlock();
    await waitFor(() => expect(configCalls).toBeGreaterThan(0));
    await waitFor(() => expect(within(block).queryByRole("button", RUN) !== null).toBe(offered));
    for (const slot of ["header", "footer", "preview"]) expect(screen.getByTestId(`probe-${slot}`)).toHaveTextContent(/^none$/);
  });
});

describe("public page frames run as a visitor", () => {
  function renderPublic(policy: FrameScriptsPolicy) {
    stubFetch(policy);
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    render(
      <QueryClientProvider client={queryClient}>
        <ThemeProvider>
          <MemoryRouter initialEntries={["/p/start"]}>
            {/* Even inside a member page, the public page's own context decides. */}
            <FrameRunContext.Provider value="member">
              <PublicNoteEditor doc={frameDoc()} publicRef={{ kind: "token", token: "t".repeat(43) }} links={[]} />
            </FrameRunContext.Provider>
          </MemoryRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    );
    return queryClient;
  }

  it("members gives no Run", async () => {
    const queryClient = renderPublic("members");
    const block = await frameBlock();
    await waitFor(() => expect(queryClient.getQueryState(["auth-config"])?.status).toBe("success"));
    expect(within(block).queryByRole("button", RUN)).toBeNull();
    expect(within(block).getByText("Scripts off")).toBeInTheDocument();
  });

  it("everyone gives Run", async () => {
    renderPublic("everyone");
    const block = await frameBlock();
    await waitFor(() => expect(within(block).getByRole("button", RUN)).toBeInTheDocument());
  });
});
