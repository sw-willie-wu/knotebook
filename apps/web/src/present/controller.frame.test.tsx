import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import type * as Y from "yjs";
import { blocksToYDoc } from "@blocknote/core/yjs";
import { YDOC_FRAGMENT } from "@knotebook/shared";
import i18n from "@/i18n";
import type { SandboxFrameOptions } from "@/lib/sandbox-frame";
import { ThemeProvider } from "@/theme";
import { FakeReveal } from "@/test/fake-reveal";
import { PresentationShell } from "./PresentationShell";
import PresentationOverlay from "./PresentationOverlay";
import { createExportEditor } from "./render";

vi.mock("reveal.js", async () => ({ default: (await import("@/test/fake-reveal")).FakeReveal }));

interface Mount {
  container: HTMLElement;
  options: SandboxFrameOptions;
  destroy: ReturnType<typeof vi.fn>;
}
const sandbox = vi.hoisted(() => ({ mounts: [] as Mount[] }));
vi.mock("@/lib/sandbox-frame", async (importOriginal) => {
  const real = await importOriginal<typeof import("@/lib/sandbox-frame")>();
  return {
    ...real,
    mountSandboxFrame: vi.fn((container: HTMLElement, options: SandboxFrameOptions) => {
      const element = document.createElement("span");
      element.setAttribute("data-mock-frame", "");
      container.append(element);
      const destroy = vi.fn(() => element.remove());
      sandbox.mounts.push({ container, options, destroy });
      options.onState("loading", "static");
      return { destroy };
    }),
  };
});

const BASE = "/n/tester/my-note";
const PLAIN = "<p>one</p>";
const EXECUTABLE = '<p>two</p><script>window.__hit = 1</script><img src=x onerror="window.__hit = 2">';

function makeDoc(frameB = EXECUTABLE): Y.Doc {
  return blocksToYDoc(
    createExportEditor(),
    [
      { id: "a", type: "heading", props: { level: 2 }, content: "A" },
      { id: "fa", type: "frame", props: { html: PLAIN, height: 240 } },
      { id: "b", type: "heading", props: { level: 2 }, content: "B" },
      { id: "fb", type: "frame", props: { html: frameB } },
    ] as never,
    YDOC_FRAGMENT,
  );
}

function setup(doc: Y.Doc) {
  window.history.replaceState(null, "", `${BASE}?present`);
  const client = new QueryClient();
  const tree = (source: Y.Doc) => (
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[`${BASE}?present`]}>
          <Routes>
            <Route
              path="/n/:handle/:slug"
              element={
                <PresentationShell title="T" status="ready">
                  <PresentationOverlay variant="public" doc={source} title="T" publicRef={{ kind: "token", token: "t" }} />
                </PresentationShell>
              }
            />
          </Routes>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>
  );
  const result = render(tree(doc));
  return { ...result, rerenderWith: (next: Y.Doc) => result.rerender(tree(next)) };
}

const instance = async () => {
  await waitFor(() => expect(FakeReveal.instances.length).toBeGreaterThan(0));
  return FakeReveal.instances.at(-1)!;
};
const ready = async () => {
  const deck = await instance();
  await waitFor(() => expect(deck.listenerCount("slidechanged")).toBe(1));
  return deck;
};
const frameIn = (slideId: string) => document.querySelector<HTMLElement>(`[data-kn-slide-id="${slideId}"] [data-kn-frame]`)!;
const mountFor = (slideId: string) => sandbox.mounts.filter((m) => frameIn(slideId)?.contains(m.container)).at(-1)!;

describe("presentation controller: frames", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    FakeReveal.reset();
    sandbox.mounts.length = 0;
  });

  afterEach(() => {
    window.history.replaceState(null, "", "/");
  });

  it("controller mounts static frames after ready and destroys them on teardown", async () => {
    FakeReveal.autoResolve = false;
    const { unmount } = setup(makeDoc());
    const deck = await instance();
    await waitFor(() => expect(frameIn("b")).not.toBeNull());
    expect(sandbox.mounts).toHaveLength(0);
    expect(frameIn("a").getAttribute("data-state")).toBe("pending");

    await act(async () => {
      deck.resolveInit();
      await Promise.resolve();
    });
    await ready();
    expect(sandbox.mounts).toHaveLength(2);
    expect(sandbox.mounts.map((m) => [m.options.html, m.options.mode])).toEqual([
      [PLAIN, "static"],
      [EXECUTABLE, "static"],
    ]);
    expect(mountFor("a").container.classList.contains("kn-present-frame-box")).toBe(true);
    expect(mountFor("a").container.style.height).toBe("240px");
    expect(mountFor("b").container.style.height).toBe("320px");

    const mounts = [...sandbox.mounts];
    unmount();
    for (const m of mounts) expect(m.destroy).toHaveBeenCalledTimes(1);
  });

  it("an executable source gets the no-run title and a Scripts off label once shown; a plain one gets neither", async () => {
    setup(makeDoc());
    await ready();
    expect(mountFor("a").options.title).toBe("HTML frame");
    expect(mountFor("b").options.title).toBe("HTML frame — scripts don't run here");
    expect(frameIn("a").querySelector(".kn-present-frame-label")).toBeNull();
    const label = frameIn("b").querySelector<HTMLElement>(".kn-present-frame-label")!;
    expect(label.hidden).toBe(true);

    act(() => mountFor("b").options.onState("shown", "static"));
    expect(frameIn("b").getAttribute("data-state")).toBe("static");
    expect(label.hidden).toBe(false);
    expect(label.textContent).toBe("Scripts off");
    expect(label.title).toBe("Scripts in this frame don't run here.");
  });

  it("the page's own DOM holds nothing built from the source", async () => {
    setup(makeDoc());
    await ready();
    const slides = document.querySelector(".reveal .slides")!;
    expect(slides.querySelector("script, img, svg, iframe, pre, code")).toBeNull();
    expect(slides.textContent).not.toContain("__hit");
  });

  it("stopped and failed show their message and Show again mounts a fresh static frame", async () => {
    setup(makeDoc());
    await ready();
    const first = mountFor("b");
    act(() => first.options.onState("stopped", "static"));
    expect(frameIn("b").getAttribute("data-state")).toBe("stopped");
    expect(frameIn("b").textContent).toContain("This frame was stopped because it reloaded or tried to open another page.");
    expect(frameIn("b").querySelector<HTMLElement>(".kn-present-frame-label")!.hidden).toBe(true);

    fireEvent.click(frameIn("b").querySelector("button")!);
    expect(first.destroy).toHaveBeenCalledTimes(1);
    const second = mountFor("b");
    expect(second).not.toBe(first);
    expect([second.options.html, second.options.mode]).toEqual([EXECUTABLE, "static"]);
    expect(frameIn("b").textContent).not.toContain("stopped");
    expect(frameIn("b").querySelectorAll(".kn-present-frame-label")).toHaveLength(1);

    act(() => second.options.onState("failed", "static"));
    expect(frameIn("b").getAttribute("data-state")).toBe("hostFailed");
    expect(frameIn("b").textContent).toContain("This frame couldn't be loaded.");
    expect(frameIn("b").querySelector("button")!.textContent).toBe("Show again");
  });

  it("a replaced slide destroys its frames", async () => {
    const { rerenderWith } = setup(makeDoc());
    await ready();
    const a = mountFor("a");
    const b = mountFor("b");
    const oldB = frameIn("b");

    rerenderWith(makeDoc("<p>changed</p>"));
    await waitFor(() => expect(b.destroy).toHaveBeenCalledTimes(1));
    expect(oldB.isConnected).toBe(false);
    await waitFor(() => expect(mountFor("b").options.html).toBe("<p>changed</p>"));
    expect(a.destroy).not.toHaveBeenCalled();
    expect(sandbox.mounts.filter((m) => m.options.html === PLAIN)).toHaveLength(1);
  });

  it("a removed slide destroys its frames", async () => {
    const { rerenderWith } = setup(makeDoc());
    await ready();
    const a = mountFor("a");
    const b = mountFor("b");
    const oldB = frameIn("b");

    rerenderWith(
      blocksToYDoc(
        createExportEditor(),
        [
          { id: "a", type: "heading", props: { level: 2 }, content: "A" },
          { id: "fa", type: "frame", props: { html: PLAIN, height: 240 } },
        ] as never,
        YDOC_FRAGMENT,
      ),
    );
    await waitFor(() => expect(b.destroy).toHaveBeenCalledTimes(1));
    expect(oldB.isConnected).toBe(false);
    expect(document.querySelector('[data-kn-slide-id="b"]')).toBeNull();
    expect(a.destroy).not.toHaveBeenCalled();
    expect(sandbox.mounts).toHaveLength(2);
  });
});
