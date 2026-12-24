import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import { act, cleanup, fireEvent, render, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { BrowserRouter, Route, Routes } from "react-router";
import { blocksToYDoc } from "@blocknote/core/yjs";
import { YDOC_FRAGMENT } from "@knotebook/shared";
import i18n from "@/i18n";
import type { SandboxFrameOptions } from "@/lib/sandbox-frame";
import { ThemeProvider } from "@/theme";
import { PresentationShell } from "./PresentationShell";
import PresentationOverlay from "./PresentationOverlay";
import { createExportEditor } from "./render";

// Real reveal.js, so the keys go through its own document keydown handler.
const captured = vi.hoisted(() => ({ instances: [] as { getIndices(): { h: number } }[] }));
vi.mock("reveal.js", async (importOriginal) => {
  const Real = (await importOriginal<typeof import("reveal.js")>()).default as unknown as new (el: HTMLElement, o: object) => never;
  function Wrapped(el: HTMLElement, options: object) {
    const instance = new Real(el, options);
    captured.instances.push(instance as never);
    return instance;
  }
  return { default: Wrapped };
});

const sandbox = vi.hoisted(() => ({ mounts: [] as { container: HTMLElement; options: SandboxFrameOptions }[] }));
vi.mock("@/lib/sandbox-frame", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/sandbox-frame")>();
  return {
    ...real,
    mountSandboxFrame: vi.fn((container: HTMLElement, options: SandboxFrameOptions) => {
      const element = document.createElement("span");
      container.append(element);
      sandbox.mounts.push({ container, options });
      options.onState("loading", options.mode);
      return { destroy: () => element.remove() };
    }),
  };
});

const SCRIPT = "<p>two</p><script>1</script>";

describe("presentation: keys with Run focused (real reveal.js)", () => {
  let intervals: MockInstance<typeof setInterval>;
  let timeouts: MockInstance<typeof setTimeout>;
  let fetchMock: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    captured.instances.length = 0;
    sandbox.mounts.length = 0;
    intervals = vi.spyOn(globalThis, "setInterval");
    timeouts = vi.spyOn(globalThis, "setTimeout");
    fetchMock = vi.fn(async () =>
      new Response(
        JSON.stringify({ providers: [], registration: { enabled: false, providerIds: [] }, passwordLogin: { enabled: true }, autoVersionsEnabled: true, frameScripts: "members" }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      ),
    );
    vi.stubGlobal("fetch", fetchMock);
  });

  afterEach(() => {
    // reveal 6.0.2 leaves a 1 s interval and a cursor-hide timeout behind after destroy().
    cleanup();
    for (const result of intervals.mock.results) if (result.type === "return") clearInterval(result.value);
    for (const result of timeouts.mock.results) if (result.type === "return") clearTimeout(result.value);
    intervals.mockRestore();
    timeouts.mockRestore();
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  it("arrow keys and Space change slides and never press Run; Enter is left to the button", async () => {
    window.history.replaceState(null, "", "/n/tester/my-note?present#/b");
    const doc = blocksToYDoc(
      createExportEditor(),
      [
        { id: "a", type: "heading", props: { level: 2 }, content: "A" },
        { id: "b", type: "heading", props: { level: 2 }, content: "B" },
        { id: "fb", type: "frame", props: { html: SCRIPT } },
        { id: "c", type: "heading", props: { level: 2 }, content: "C" },
        { id: "d", type: "heading", props: { level: 2 }, content: "D" },
      ] as never,
      YDOC_FRAGMENT,
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ThemeProvider>
          <BrowserRouter>
            <Routes>
              <Route
                path="/n/:handle/:slug"
                element={
                  <PresentationShell title="T" status="ready">
                    <PresentationOverlay variant="member" doc={doc} title="T" />
                  </PresentationShell>
                }
              />
            </Routes>
          </BrowserRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(document.querySelector(".reveal.ready")).not.toBeNull());
    const deck = captured.instances[0]!;
    expect(deck.getIndices().h).toBe(2);
    const frame = document.querySelector<HTMLElement>('[data-kn-slide-id="b"] [data-kn-frame]')!;
    await waitFor(() => expect(sandbox.mounts.filter((mount) => frame.contains(mount.container)).at(-1)!.options.title).toBe("HTML frame"));
    act(() => sandbox.mounts.filter((mount) => frame.contains(mount.container)).at(-1)!.options.onState("shown", "static"));
    const run = within(frame).getByRole("button", { name: "Run the scripts in this frame", hidden: true });
    expect(run.hidden).toBe(false);
    const calls = fetchMock.mock.calls.length;

    run.focus();
    expect(document.activeElement).toBe(run);
    expect(fireEvent.keyDown(run, { key: "ArrowRight", code: "ArrowRight", keyCode: 39 })).toBe(false);
    await waitFor(() => expect(deck.getIndices().h).toBe(3));
    fireEvent.keyDown(run, { key: "ArrowLeft", code: "ArrowLeft", keyCode: 37 });
    await waitFor(() => expect(deck.getIndices().h).toBe(2));

    expect(fireEvent.keyDown(run, { key: " ", code: "Space", keyCode: 32 })).toBe(false);
    expect(fireEvent.keyUp(run, { key: " ", code: "Space", keyCode: 32 })).toBe(false);
    await waitFor(() => expect(deck.getIndices().h).toBe(3));

    expect(fireEvent.keyDown(run, { key: "Enter", code: "Enter", keyCode: 13 })).toBe(true);
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(fetchMock.mock.calls.length).toBe(calls);
    expect(sandbox.mounts.some((mount) => mount.options.mode === "run")).toBe(false);
  });

  it("a click on Run in the overview only goes to that slide", async () => {
    window.history.replaceState(null, "", "/n/tester/my-note?present#/b");
    const doc = blocksToYDoc(
      createExportEditor(),
      [
        { id: "b", type: "heading", props: { level: 2 }, content: "B" },
        { id: "c", type: "heading", props: { level: 2 }, content: "C" },
        { id: "fc", type: "frame", props: { html: SCRIPT } },
      ] as never,
      YDOC_FRAGMENT,
    );
    render(
      <QueryClientProvider client={new QueryClient({ defaultOptions: { queries: { retry: false } } })}>
        <ThemeProvider>
          <BrowserRouter>
            <Routes>
              <Route
                path="/n/:handle/:slug"
                element={
                  <PresentationShell title="T" status="ready">
                    <PresentationOverlay variant="member" doc={doc} title="T" />
                  </PresentationShell>
                }
              />
            </Routes>
          </BrowserRouter>
        </ThemeProvider>
      </QueryClientProvider>,
    );
    await waitFor(() => expect(document.querySelector(".reveal.ready")).not.toBeNull());
    const deck = captured.instances[0]!;
    expect(deck.getIndices().h).toBe(1);
    const frame = document.querySelector<HTMLElement>('[data-kn-slide-id="c"] [data-kn-frame]')!;
    await waitFor(() => expect(sandbox.mounts.filter((mount) => frame.contains(mount.container)).at(-1)!.options.title).toBe("HTML frame"));
    act(() => sandbox.mounts.filter((mount) => frame.contains(mount.container)).at(-1)!.options.onState("shown", "static"));
    const run = within(frame).getByRole("button", { name: "Run the scripts in this frame", hidden: true });
    const calls = fetchMock.mock.calls.length;

    fireEvent.keyDown(document.body, { key: "o", code: "KeyO", keyCode: 79 });
    expect(document.querySelector(".reveal.overview")).not.toBeNull();
    await act(async () => {
      fireEvent.click(run);
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(document.querySelector(".reveal.overview")).toBeNull();
    expect(deck.getIndices().h).toBe(2);
    expect(fetchMock.mock.calls.length).toBe(calls);
    expect(sandbox.mounts.some((mount) => mount.options.mode === "run")).toBe(false);

    await act(async () => {
      fireEvent.click(run);
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    await waitFor(() => expect(sandbox.mounts.filter((mount) => mount.options.mode === "run")).toHaveLength(1));
  });
});
