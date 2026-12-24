import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { MemoryRouter, Route, Routes } from "react-router";
import type * as Y from "yjs";
import { blocksToYDoc } from "@blocknote/core/yjs";
import { YDOC_FRAGMENT, type AuthConfigDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { AUTH_CONFIG_QUERY_KEY } from "@/api/authConfig";
import type { SandboxFrameOptions } from "@/lib/sandbox-frame";
import { ThemeProvider } from "@/theme";
import { FakeReveal } from "@/test/fake-reveal";
import { frameRunContextOf } from "./controller";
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
      options.onState("loading", options.mode);
      return { destroy };
    }),
  };
});

const BASE = "/n/tester/my-note";
const PLAIN = "<p>one</p>";
const SCRIPT = '<p>two</p><script>document.body.dataset.ran = "1"</script>';
const SCRIPT_2 = "<p>three</p><script>1</script>";

const RUN = "Run the scripts in this frame";
const STOP = "Stop the scripts in this frame";

type Variant = "member" | "public";

function config(frameScripts: string | undefined): AuthConfigDto {
  return { providers: [], registration: { enabled: false, providerIds: [] }, passwordLogin: { enabled: true }, autoVersionsEnabled: true, frameScripts } as AuthConfigDto;
}

/** What GET /api/auth/config answers; read when each request is sent. */
const net = {
  policy: "members" as string | undefined,
  mode: "answer" as "answer" | "fail" | "hold",
  calls: 0,
  held: [] as (() => void)[],
};

function stubFetch() {
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url !== "/api/auth/config") throw new Error(`unexpected fetch: ${url}`);
      net.calls += 1;
      const { policy, mode } = net;
      if (mode === "hold") await new Promise<void>((resolve) => net.held.push(resolve));
      if (mode === "fail") throw new TypeError("network down");
      return new Response(JSON.stringify(config(policy)), { status: 200, headers: { "Content-Type": "application/json" } });
    }),
  );
}

const releaseHeld = async () => {
  await act(async () => {
    for (const release of net.held.splice(0)) release();
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

function makeDoc({ frames = [SCRIPT], note }: { frames?: string[]; note?: string } = {}): Y.Doc {
  return blocksToYDoc(
    createExportEditor(),
    [
      { id: "a", type: "heading", props: { level: 2 }, content: "A" },
      { id: "fa", type: "frame", props: { html: PLAIN } },
      { id: "b", type: "heading", props: { level: 2 }, content: "B" },
      ...frames.map((html, index) => ({ id: `fb${index}`, type: "frame", props: { html } })),
      ...(note === undefined ? [] : [{ id: "pb", type: "paragraph", content: note }]),
      { id: "c", type: "heading", props: { level: 2 }, content: "C" },
      { id: "pc", type: "paragraph", content: "end" },
    ] as never,
    YDOC_FRAGMENT,
  );
}

function setup({ variant = "member", doc = makeDoc(), hash = "#/b" }: { variant?: Variant; doc?: Y.Doc; hash?: string } = {}) {
  window.history.replaceState(null, "", `${BASE}?present${hash}`);
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const overlay = (source: Y.Doc) =>
    variant === "member" ? (
      <PresentationOverlay variant="member" doc={source} title="T" />
    ) : (
      <PresentationOverlay variant="public" doc={source} title="T" publicRef={{ kind: "token", token: "t" }} />
    );
  const tree = (source: Y.Doc) => (
    <QueryClientProvider client={client}>
      <ThemeProvider>
        <MemoryRouter initialEntries={[`${BASE}?present${hash}`]}>
          <Routes>
            <Route
              path="/n/:handle/:slug"
              element={
                <PresentationShell title="T" status="ready">
                  {overlay(source)}
                </PresentationShell>
              }
            />
          </Routes>
        </MemoryRouter>
      </ThemeProvider>
    </QueryClientProvider>
  );
  const result = render(tree(doc));
  return { ...result, client, rerenderWith: (next: Y.Doc) => result.rerender(tree(next)) };
}

const ready = async () => {
  await waitFor(() => expect(FakeReveal.instances.length).toBeGreaterThan(0));
  const deck = FakeReveal.instances.at(-1)!;
  await waitFor(() => expect(deck.listenerCount("slidechanged")).toBe(1));
  return deck;
};

const frameIn = (slideId: string, index = 0) => document.querySelectorAll<HTMLElement>(`[data-kn-slide-id="${slideId}"] [data-kn-frame]`)[index]!;
const mountsOf = (frame: HTMLElement) => sandbox.mounts.filter((mount) => frame.contains(mount.container));
const lastMount = (frame: HTMLElement) => mountsOf(frame).at(-1)!;
const runMounts = () => sandbox.mounts.filter((mount) => mount.options.mode === "run");
// reveal's stylesheet hides slide sections in jsdom (no current slide there), so role queries would skip every slide.
const shownButton = (frame: HTMLElement, name: string) => {
  const button = within(frame).queryByRole("button", { name, hidden: true });
  return button !== null && !button.closest("[hidden]") ? button : null;
};
const runButton = (frame: HTMLElement) => shownButton(frame, RUN);
const stopButton = (frame: HTMLElement) => shownButton(frame, STOP);
const status = (frame: HTMLElement) => frame.querySelector('[role="status"]')?.textContent ?? "";
const visibleText = (frame: HTMLElement, text: string) => Array.from(frame.querySelectorAll<HTMLElement>("span, p")).some((el) => el.textContent === text && !el.closest("[hidden]") && !el.classList.contains("sr-only"));

const settled = async (client: QueryClient) => {
  await waitFor(() => expect(client.getQueryState(AUTH_CONFIG_QUERY_KEY)?.fetchStatus).toBe("idle"));
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
};

/** Opens the deck on slide b, lets the setting arrive, and reports the latest static mount of b's frame as shown. */
async function opened(options: Parameters<typeof setup>[0] = {}) {
  const result = setup(options);
  const deck = await ready();
  await waitFor(() => expect(net.calls).toBeGreaterThan(0));
  await settled(result.client);
  const shownStatic = (index = 0) => act(() => lastMount(frameIn("b", index)).options.onState("shown", "static"));
  shownStatic();
  return { ...result, deck, shownStatic };
}

async function press(button: HTMLElement | null) {
  expect(button).not.toBeNull();
  await act(async () => {
    fireEvent.click(button!);
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

/** Presses Run on b's frame and reports the run mount as running. */
async function running(options: Parameters<typeof setup>[0] = {}) {
  const result = await opened(options);
  await press(runButton(frameIn("b")));
  await waitFor(() => expect(runMounts()).toHaveLength(1));
  act(() => runMounts()[0]!.options.onState("shown", "run"));
  return result;
}

describe("presentation: running HTML frames (#695)", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    FakeReveal.reset();
    sandbox.mounts.length = 0;
    Object.assign(net, { policy: "members", mode: "answer", calls: 0, held: [] });
    stubFetch();
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    window.history.replaceState(null, "", "/");
  });

  it("the run context comes from the overlay's variant only", () => {
    expect(frameRunContextOf("member")).toBe("member");
    expect(frameRunContextOf("public")).toBe("public");
    for (const other of ["Member", "PUBLIC", "", "none", undefined, null, 1, {}]) expect(frameRunContextOf(other)).toBe("none");
  });

  it.each<[Variant, string | undefined, boolean]>([
    ["member", "off", false],
    ["member", "members", true],
    ["member", "everyone", true],
    ["member", undefined, false],
    ["member", "bogus", false],
    ["public", "off", false],
    ["public", "members", false],
    ["public", "everyone", true],
    ["public", undefined, false],
  ])("presentation shows Run for executable frames when the variant may run: %s with %s -> %s", async (variant, policy, offered) => {
    net.policy = policy;
    await opened({ variant });
    const frame = frameIn("b");
    expect(runButton(frame) !== null).toBe(offered);
    expect(lastMount(frame).options.title).toBe(offered ? "HTML frame" : "HTML frame — scripts don't run here");
    expect(visibleText(frame, "Scripts off")).toBe(!offered);
    expect(runButton(frameIn("a"))).toBeNull();
    expect(sandbox.mounts.every((mount) => mount.options.mode === "static")).toBe(true);
  });

  it("public variant with members shows no Run", async () => {
    net.policy = "members";
    await opened({ variant: "public" });
    expect(runButton(frameIn("b"))).toBeNull();
    expect(visibleText(frameIn("b"), "Scripts off")).toBe(true);
  });

  it.each(["hold", "fail"] as const)("Run hidden while the setting is unknown (%s)", async (mode) => {
    net.mode = mode;
    const result = setup();
    await ready();
    await waitFor(() => expect(net.calls).toBe(1));
    if (mode === "fail") await settled(result.client);
    act(() => lastMount(frameIn("b")).options.onState("shown", "static"));
    expect(runButton(frameIn("b"))).toBeNull();
    expect(visibleText(frameIn("b"), "Scripts off")).toBe(true);
  });

  it("a deck without executable frames asks nothing", async () => {
    const result = setup({ doc: makeDoc({ frames: [PLAIN] }) });
    await ready();
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 20));
    });
    expect(net.calls).toBe(0);
    expect(result.client.getQueryState(AUTH_CONFIG_QUERY_KEY)?.status ?? "none").not.toBe("success");
  });

  it("Run refetches and mounts run mode", async () => {
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    try {
      await opened();
      const frame = frameIn("b");
      const staticMount = lastMount(frame);
      const href = window.location.href;
      expect(net.calls).toBe(1);

      await press(runButton(frame));
      expect(net.calls).toBe(2);
      await waitFor(() => expect(runMounts()).toHaveLength(1));
      const runMount = runMounts()[0]!;
      expect(runMount.options.html).toBe(SCRIPT);
      expect(runMount.options.title).toBe("HTML frame");
      expect(frame.contains(runMount.container)).toBe(true);
      expect(staticMount.destroy).toHaveBeenCalledTimes(1);
      expect(frame.getAttribute("data-state")).toBe("pending");
      expect(stopButton(frame)).not.toBeNull();
      expect(runButton(frame)).toBeNull();

      act(() => runMount.options.onState("shown", "run"));
      expect(frame.getAttribute("data-state")).toBe("running");
      expect(status(frame)).toBe("Scripts running");
      expect(stopButton(frame)).not.toBeNull();
      expect(runButton(frame)).toBeNull();
      expect(setItem).not.toHaveBeenCalled();
      expect(window.location.href).toBe(href);
    } finally {
      setItem.mockRestore();
    }
  });

  it("pressing Run twice while the refetch is pending mounts one run frame", async () => {
    await opened();
    net.mode = "hold";
    const button = runButton(frameIn("b"));
    await press(button);
    await press(button);
    expect(net.calls).toBe(2);
    await releaseHeld();
    await waitFor(() => expect(runMounts()).toHaveLength(1));
  });

  it("Run is dropped when the refetch says off", async () => {
    await opened();
    net.policy = "off";
    await press(runButton(frameIn("b")));
    await waitFor(() => expect(runButton(frameIn("b"))).toBeNull());
    expect(runMounts()).toHaveLength(0);
    act(() => lastMount(frameIn("b")).options.onState("shown", "static"));
    expect(visibleText(frameIn("b"), "Scripts off")).toBe(true);
    expect(runButton(frameIn("b"))).toBeNull();
  });

  it("a refetch that fails on Run runs nothing and takes Run away", async () => {
    const result = await opened();
    net.mode = "fail";
    await press(runButton(frameIn("b")));
    await settled(result.client);
    expect(runMounts()).toHaveLength(0);
    act(() => lastMount(frameIn("b")).options.onState("shown", "static"));
    expect(runButton(frameIn("b"))).toBeNull();
  });

  it("a press whose request a later press supersedes runs nothing and keeps its button", async () => {
    await opened({ doc: makeDoc({ frames: [SCRIPT, SCRIPT_2] }) });
    act(() => lastMount(frameIn("b", 1)).options.onState("shown", "static"));
    const first = frameIn("b", 0);
    const second = frameIn("b", 1);
    const firstStatic = lastMount(first);
    net.mode = "hold";
    await press(runButton(first));
    await press(runButton(second));
    await releaseHeld();
    await waitFor(() => expect(runMounts()).toHaveLength(1));
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 10));
    });
    expect(runMounts().map((mount) => mount.options.html)).toEqual([SCRIPT_2]);
    expect(firstStatic.destroy).not.toHaveBeenCalled();
    expect(runButton(first)).not.toBeNull();
  });

  it.each(["slide change", "slide change and back", "re-render", "teardown"] as const)(
    "a %s while the refetch is pending runs nothing",
    async (event) => {
      const { deck, rerenderWith, unmount } = await opened();
      const frame = frameIn("b");
      net.mode = "hold";
      await press(runButton(frame));
      expect(net.held).toHaveLength(1);
      if (event === "slide change") act(() => deck.slide(3));
      if (event === "slide change and back") {
        act(() => deck.slide(3));
        act(() => deck.slide(2));
      }
      if (event === "re-render") {
        rerenderWith(makeDoc({ note: "more" }));
        await waitFor(() => expect(frame.isConnected).toBe(false));
      }
      if (event === "teardown") unmount();
      await releaseHeld();
      await act(async () => {
        await new Promise((resolve) => setTimeout(resolve, 10));
      });
      expect(runMounts()).toHaveLength(0);
    },
  );

  it("a press on a frame outside the current slide does nothing", async () => {
    const { deck } = await opened();
    act(() => deck.slide(3));
    const before = net.calls;
    await press(runButton(frameIn("b")));
    expect(net.calls).toBe(before);
    expect(runMounts()).toHaveLength(0);
  });

  it("re-rendered slide returns frames to static", async () => {
    const { rerenderWith } = await running();
    const frame = frameIn("b");
    const runMount = runMounts()[0]!;
    rerenderWith(makeDoc({ note: "more" }));
    await waitFor(() => expect(frame.isConnected).toBe(false));
    expect(runMount.destroy).toHaveBeenCalledTimes(1);
    await waitFor(() => expect(frameIn("b")).not.toBe(frame));
    const rebuilt = frameIn("b");
    await waitFor(() => expect(mountsOf(rebuilt)).toHaveLength(1));
    expect([lastMount(rebuilt).options.html, lastMount(rebuilt).options.mode]).toEqual([SCRIPT, "static"]);
    expect(runMounts()).toHaveLength(1);
    expect(stopButton(rebuilt)).toBeNull();
  });

  it("an unchanged slide keeps running when another slide is re-rendered", async () => {
    const { rerenderWith } = await running();
    const frame = frameIn("b");
    const a = frameIn("a");
    rerenderWith(
      blocksToYDoc(
        createExportEditor(),
        [
          { id: "a", type: "heading", props: { level: 2 }, content: "A" },
          { id: "fa", type: "frame", props: { html: "<p>changed</p>" } },
          { id: "b", type: "heading", props: { level: 2 }, content: "B" },
          { id: "fb0", type: "frame", props: { html: SCRIPT } },
          { id: "c", type: "heading", props: { level: 2 }, content: "C" },
          { id: "pc", type: "paragraph", content: "end" },
        ] as never,
        YDOC_FRAGMENT,
      ),
    );
    await waitFor(() => expect(a.isConnected).toBe(false));
    expect(frame.isConnected).toBe(true);
    expect(runMounts()[0]!.destroy).not.toHaveBeenCalled();
    expect(frame.getAttribute("data-state")).toBe("running");
  });

  it("a new source on a running frame's slide comes back static", async () => {
    const { rerenderWith } = await running();
    const frame = frameIn("b");
    rerenderWith(makeDoc({ frames: [SCRIPT_2] }));
    await waitFor(() => expect(frame.isConnected).toBe(false));
    await waitFor(() => expect(mountsOf(frameIn("b"))).toHaveLength(1));
    expect(lastMount(frameIn("b")).options).toMatchObject({ html: SCRIPT_2, mode: "static" });
    expect(runMounts().filter((mount) => mount.options.html === SCRIPT_2)).toHaveLength(0);
  });

  it("of two frames with the same source, Run runs the one pressed", async () => {
    await opened({ doc: makeDoc({ frames: [SCRIPT, SCRIPT] }) });
    act(() => lastMount(frameIn("b", 1)).options.onState("shown", "static"));
    const first = frameIn("b", 0);
    const second = frameIn("b", 1);
    await press(runButton(second));
    await waitFor(() => expect(runMounts()).toHaveLength(1));
    expect(second.contains(runMounts()[0]!.container)).toBe(true);
    expect(mountsOf(first).every((mount) => mount.options.mode === "static")).toBe(true);
  });

  it("leaving the slide returns a running frame to static", async () => {
    const { deck } = await running();
    const frame = frameIn("b");
    const runMount = runMounts()[0]!;
    act(() => deck.slide(3));
    expect(runMount.destroy).toHaveBeenCalledTimes(1);
    expect([lastMount(frame).options.mode, lastMount(frame).options.html]).toEqual(["static", SCRIPT]);
    expect(status(frame)).toBe("Scripts stopped");
    act(() => deck.slide(2));
    expect(runMounts()).toHaveLength(1);
    expect(lastMount(frame).options.mode).toBe("static");
  });

  it("teardown destroys running frames", async () => {
    const { unmount } = await running();
    const runMount = runMounts()[0]!;
    const count = sandbox.mounts.length;
    unmount();
    expect(runMount.destroy).toHaveBeenCalledTimes(1);
    expect(sandbox.mounts).toHaveLength(count);
  });

  it("Stop returns the frame to static and announces it", async () => {
    await running();
    const frame = frameIn("b");
    const runMount = runMounts()[0]!;
    await press(stopButton(frame));
    expect(runMount.destroy).toHaveBeenCalledTimes(1);
    expect(lastMount(frame).options.mode).toBe("static");
    expect(stopButton(frame)).toBeNull();
    expect(status(frame)).toBe("Scripts stopped");
    act(() => lastMount(frame).options.onState("shown", "static"));
    expect(runButton(frame)).not.toBeNull();
  });

  it("host answering static shows the site-off note", async () => {
    await opened();
    const frame = frameIn("b");
    await press(runButton(frame));
    await waitFor(() => expect(runMounts()).toHaveLength(1));
    const count = sandbox.mounts.length;
    act(() => runMounts()[0]!.options.onState("shown", "static"));
    expect(frame.getAttribute("data-state")).toBe("static");
    expect(visibleText(frame, "Scripts are turned off on this site.")).toBe(true);
    expect(status(frame)).toBe("Scripts are turned off on this site.");
    expect(runButton(frame)).toBeNull();
    expect(stopButton(frame)).toBeNull();
    expect(sandbox.mounts).toHaveLength(count);
  });

  it("a running frame moved in the DOM comes back static with Run", async () => {
    await running();
    const frame = frameIn("b");
    const runMount = runMounts()[0]!;
    act(() => runMount.options.onState("loading", "static"));
    expect(runMount.destroy).toHaveBeenCalledTimes(1);
    expect(lastMount(frame).options.mode).toBe("static");
    expect(lastMount(frame)).not.toBe(runMount);
    act(() => lastMount(frame).options.onState("shown", "static"));
    expect(runButton(frame)).not.toBeNull();
    expect(stopButton(frame)).toBeNull();
  });

  it.each(["off", "unknown"] as const)("a setting that becomes %s ends a running frame", async (next) => {
    const { client } = await running();
    const frame = frameIn("b");
    const runMount = runMounts()[0]!;
    if (next === "off") act(() => client.setQueryData(AUTH_CONFIG_QUERY_KEY, config("off")));
    else {
      net.mode = "fail";
      await act(async () => {
        await client.refetchQueries({ queryKey: AUTH_CONFIG_QUERY_KEY });
      });
    }
    await waitFor(() => expect(runMount.destroy).toHaveBeenCalledTimes(1));
    expect(lastMount(frame).options.mode).toBe("static");
    act(() => lastMount(frame).options.onState("shown", "static"));
    expect(runButton(frame)).toBeNull();
    expect(visibleText(frame, "Scripts off")).toBe(true);
  });

  it("nothing runs on entering presentation mode, on a slide change or after an earlier run", async () => {
    const { unmount } = await running();
    unmount();
    sandbox.mounts.length = 0;
    FakeReveal.reset();
    const callsBefore = net.calls;
    const { deck } = await opened({ hash: "" });
    act(() => deck.slide(2));
    act(() => deck.slide(3));
    act(() => deck.slide(2));
    expect(sandbox.mounts.length).toBeGreaterThan(0);
    expect(runMounts()).toHaveLength(0);
    expect(net.calls).toBe(callsBefore + 1);
  });

  it("Run never takes the focus, and a mouse press leaves the focus where it was", async () => {
    const { deck } = await opened();
    const button = runButton(frameIn("b"))!;
    expect(button).not.toBeNull();
    const focused = document.activeElement;
    expect(focused).not.toBe(button);
    act(() => deck.slide(3));
    act(() => deck.slide(2));
    expect(document.activeElement).toBe(focused);
    expect(fireEvent.mouseDown(button)).toBe(false);
    expect(document.activeElement).toBe(focused);
    expect(button.tabIndex).toBe(0);
    expect(button.getAttribute("type")).toBe("button");
  });

  it("Space released on a focused Run is not a press", async () => {
    await opened();
    const button = runButton(frameIn("b"))!;
    button.focus();
    expect(fireEvent.keyUp(button, { key: " ", code: "Space", keyCode: 32 })).toBe(false);
    expect(fireEvent.keyUp(button, { key: "Enter", code: "Enter", keyCode: 13 })).toBe(true);
  });

  it("Run and Stop use the frame strings in Traditional Chinese", async () => {
    await i18n.changeLanguage("zh-TW");
    await opened();
    const frame = frameIn("b");
    const run = shownButton(frame, "執行這個區塊裡的程式")!;
    expect(run.textContent).toContain("執行");
    await press(run);
    await waitFor(() => expect(runMounts()).toHaveLength(1));
    act(() => runMounts()[0]!.options.onState("shown", "run"));
    const stop = shownButton(frame, "停止這個區塊裡的程式")!;
    expect(stop.textContent).toContain("停止");
    expect(status(frame)).toBe("程式執行中");
    await press(stop);
    expect(status(frame)).toBe("程式已停止");
  });
});
