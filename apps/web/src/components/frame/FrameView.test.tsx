import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render as renderInto, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactElement, ReactNode } from "react";
import { FRAME_HTML_MAX_BYTES, type AuthConfigDto, type FrameRunContext as FrameRunContextValue, type FrameScriptsPolicy } from "@knotebook/shared";
import type { SandboxFrameMode, SandboxFrameOptions, SandboxFrameState } from "@/lib/sandbox-frame";

// The real module needs a browser to load /frame-host; here only the view's states, controls and mount discipline are tested.
interface FakeMount {
  container: HTMLElement;
  options: SandboxFrameOptions;
  destroy: ReturnType<typeof vi.fn>;
}
const mounts = vi.hoisted(() => [] as FakeMount[]);
const apiMock = vi.hoisted(() => vi.fn<(path: string) => Promise<unknown>>());

vi.mock("@/lib/sandbox-frame", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sandbox-frame")>();
  return {
    ...actual,
    mountSandboxFrame: vi.fn((container: HTMLElement, options: SandboxFrameOptions) => {
      const mount: FakeMount = { container, options, destroy: vi.fn() };
      mounts.push(mount);
      // The real module reports "loading" synchronously when the container is connected, in the requested mode.
      options.onState("loading", options.mode);
      return { destroy: mount.destroy };
    }),
  };
});

vi.mock("@/api/client", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/api/client")>()), api: apiMock }));

const i18n = (await import("@/i18n")).default;
const { FrameView, FRAME_RESIZE_STEP } = await import("./FrameView");
const { FrameRunContext } = await import("./context");
const { AUTH_CONFIG_QUERY_KEY } = await import("@/api/authConfig");

let queryClient: QueryClient;
// undefined renders without a provider, so the context's own default applies.
let runContext: FrameRunContextValue | undefined;

function Wrapper({ children }: { children: ReactNode }) {
  return (
    <QueryClientProvider client={queryClient}>
      {runContext === undefined ? children : <FrameRunContext.Provider value={runContext}>{children}</FrameRunContext.Provider>}
    </QueryClientProvider>
  );
}

function render(ui: ReactElement) {
  return renderInto(ui, { wrapper: Wrapper });
}

function authConfig(frameScripts: FrameScriptsPolicy | undefined | string): AuthConfigDto {
  return {
    providers: [],
    registration: { enabled: false, providerIds: [] },
    passwordLogin: { enabled: true },
    autoVersionsEnabled: true,
    ...(frameScripts === undefined ? {} : { frameScripts: frameScripts as FrameScriptsPolicy }),
  };
}

function deferred<T>() {
  let resolve!: (value: T) => void;
  let reject!: (error: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function configCalls(): number {
  return apiMock.mock.calls.filter(([path]) => path === "/api/auth/config").length;
}

const OVER_CAP = "a".repeat(FRAME_HTML_MAX_BYTES + 1);

class FakeIntersectionObserver {
  static instances: FakeIntersectionObserver[] = [];
  readonly observe = vi.fn();
  readonly unobserve = vi.fn();
  readonly disconnect = vi.fn();
  readonly takeRecords = () => [];
  constructor(
    private readonly callback: IntersectionObserverCallback,
    readonly options?: IntersectionObserverInit,
  ) {
    FakeIntersectionObserver.instances.push(this);
  }
  fire(isIntersecting: boolean): void {
    act(() => {
      this.callback([{ isIntersecting } as IntersectionObserverEntry], this as unknown as IntersectionObserver);
    });
  }
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  mounts.length = 0;
  FakeIntersectionObserver.instances = [];
  Element.prototype.setPointerCapture = vi.fn();
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  runContext = "member";
  // By default the site's answer never arrives, so the setting stays unknown.
  apiMock.mockReset();
  apiMock.mockImplementation(() => new Promise(() => {}));
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete (Element.prototype as Partial<Element>).setPointerCapture;
  queryClient.clear();
});

function live(): FakeMount[] {
  return mounts.filter((mount) => mount.destroy.mock.calls.length === 0);
}

function last(): FakeMount {
  const mount = mounts.at(-1);
  if (mount === undefined) throw new Error("nothing was mounted");
  return mount;
}

function report(state: SandboxFrameState, mount = last(), shown: SandboxFrameMode = mount.options.mode): void {
  act(() => mount.options.onState(state, shown));
}

function stateOf(container: HTMLElement): string | null {
  return container.querySelector("[data-state]")?.getAttribute("data-state") ?? null;
}

interface Props {
  html?: unknown;
  height?: unknown;
  editable?: boolean;
  onChange?: (html: string) => void;
  onResize?: (height: number) => void;
}

function view({ html = "<p>hi</p>", height = 320, editable = true, onChange = vi.fn(), onResize = vi.fn() }: Props = {}) {
  return <FrameView html={html} height={height} editable={editable} onChange={onChange} onResize={onResize} />;
}

describe("FrameView states", () => {
  it("empty shows the add prompt and no iframe", () => {
    const { container, unmount } = render(view({ html: "  \n" }));
    expect(stateOf(container)).toBe("empty");
    expect(screen.getByRole("button", { name: "Click to add HTML" })).toBeInTheDocument();
    expect(mounts).toHaveLength(0);
    unmount();

    const readOnly = render(view({ html: "", editable: false }));
    expect(stateOf(readOnly.container)).toBe("empty");
    expect(screen.getByText("Click to add HTML").closest("button")).toBeNull();
    expect(mounts).toHaveLength(0);
  });

  it("tooLarge shows the message and no iframe", () => {
    const { container } = render(view({ html: OVER_CAP }));
    expect(stateOf(container)).toBe("tooLarge");
    expect(screen.getByText("This frame is over the 128 KB limit and isn't shown.")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Edit HTML source" })).toBeInTheDocument();
    expect(mounts).toHaveLength(0);
  });

  it("pending creates no frame until intersecting", () => {
    vi.stubGlobal("IntersectionObserver", FakeIntersectionObserver);
    const { container } = render(view());
    expect(stateOf(container)).toBe("pending");
    expect(container.querySelector("[aria-busy='true']")).not.toBeNull();
    expect(mounts).toHaveLength(0);
    const observer = FakeIntersectionObserver.instances.at(-1)!;
    expect(observer.options?.rootMargin).toBe("600px 0px");

    observer.fire(true);
    expect(mounts).toHaveLength(1);
    observer.fire(false);
    expect(live()).toHaveLength(1);
  });

  it("static after shown", () => {
    const { container } = render(view({ html: "<p>hi</p>" }));
    expect(stateOf(container)).toBe("pending");
    expect(last().options).toMatchObject({ html: "<p>hi</p>", mode: "static", title: "HTML frame" });
    report("shown");
    expect(stateOf(container)).toBe("static");
    expect(container.querySelector("[aria-busy='true']")).toBeNull();
  });

  it("executable source shows the Scripts off label and the no-run title in every context", () => {
    for (const editable of [true, false]) {
      const { container, unmount } = render(view({ html: "<p>x</p><script>go()</script>", editable }));
      report("shown");
      expect(stateOf(container)).toBe("static");
      const label = screen.getByText("Scripts off");
      expect(label).toHaveAttribute("title", "Scripts in this frame don't run here.");
      expect(label.closest("button")).toBeNull();
      expect(label.closest("[tabindex]")).toBeNull();
      expect(last().options.title).toBe("HTML frame — scripts don't run here");
      unmount();
    }
  });

  it.each([
    ["pending", null],
    ["hostFailed", "failed"],
    ["stopped", "stopped"],
    ["tooLarge", null],
  ] as const)("a source with a script shows no Scripts off label while %s", (expected, reported) => {
    const script = "<p>x</p><script>go()</script>";
    const { container } = render(view({ html: expected === "tooLarge" ? script + OVER_CAP : script }));
    if (reported !== null) report(reported);
    expect(stateOf(container)).toBe(expected);
    expect(screen.queryByText("Scripts off")).toBeNull();
  });

  it("plain source shows no label", () => {
    render(view({ html: "<style>p{color:red}</style><p>x</p>" }));
    report("shown");
    expect(screen.queryByText("Scripts off")).toBeNull();
    expect(last().options.title).toBe("HTML frame");
  });

  it("stopped shows Show again, which mounts a fresh static frame", () => {
    const { container } = render(view());
    const first = last();
    report("shown");
    report("stopped");
    expect(stateOf(container)).toBe("stopped");
    expect(screen.getAllByText("This frame was stopped because it reloaded or tried to open another page.").length).toBeGreaterThan(0);
    fireEvent.click(screen.getByRole("button", { name: "Show again" }));
    expect(first.destroy).toHaveBeenCalledTimes(1);
    expect(mounts).toHaveLength(2);
    expect(last().options.mode).toBe("static");
    expect(stateOf(container)).toBe("pending");
    report("shown");
    expect(stateOf(container)).toBe("static");
  });

  it("hostFailed shows Show again", () => {
    const { container } = render(view({ editable: false }));
    report("failed");
    expect(stateOf(container)).toBe("hostFailed");
    expect(screen.getAllByText("This frame couldn't be loaded.").length).toBeGreaterThan(0);
    expect(screen.getByRole("button", { name: "Show source" })).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Show again" }));
    expect(live()).toHaveLength(1);
    expect(mounts).toHaveLength(2);
  });

  it("announces stopped and failed frames through a status line", () => {
    const { container } = render(view());
    const status = container.querySelector("[role='status']")!;
    expect(status.textContent).toBe("");
    report("failed");
    expect(status.textContent).toBe("This frame couldn't be loaded.");
  });

  it("non-string html counts as empty", () => {
    for (const html of [42, { a: 1 }, null]) {
      const { container, unmount } = render(view({ html }));
      expect(stateOf(container)).toBe("empty");
      expect(mounts).toHaveLength(0);
      unmount();
    }
  });

  it("border is present in every state", () => {
    const seen = new Set<string>();
    const check = (container: HTMLElement) => {
      const root = container.querySelector<HTMLElement>("[data-state]")!;
      seen.add(root.getAttribute("data-state")!);
      expect(root).toHaveClass("border", "border-border", "rounded-md");
    };
    const cases: Array<[Props, SandboxFrameState | null, boolean]> = [
      [{ html: "" }, null, false],
      [{ html: OVER_CAP }, null, false],
      [{}, null, false],
      [{}, "shown", false],
      [{}, "stopped", false],
      [{}, "failed", false],
      [{}, null, true],
    ];
    for (const [props, state, edit] of cases) {
      const { container, unmount } = render(view(props));
      if (state !== null) report(state);
      if (edit) fireEvent.click(screen.getByRole("button", { name: "Edit HTML source" }));
      check(container);
      unmount();
    }
    expect([...seen].sort()).toEqual(["editing", "empty", "hostFailed", "pending", "static", "stopped", "tooLarge"]);
  });
});

describe("FrameView mount discipline", () => {
  it("html change remounts static", () => {
    const { rerender } = render(view({ html: "<p>one</p>" }));
    const first = last();
    report("shown");
    rerender(view({ html: "<p>two</p>" }));
    expect(first.destroy).toHaveBeenCalledTimes(1);
    expect(mounts).toHaveLength(2);
    expect(last().options).toMatchObject({ html: "<p>two</p>", mode: "static" });
  });

  it("height change keeps the mounted frame", () => {
    const { container, rerender } = render(view({ height: 320 }));
    report("shown");
    rerender(view({ height: 500 }));
    expect(mounts).toHaveLength(1);
    expect(live()).toHaveLength(1);
    expect(last().container.closest<HTMLElement>("[data-frame-box]")!.style.height).toBe("500px");
    expect(stateOf(container)).toBe("static");
  });

  it("a re-render with the same source keeps the mounted frame", () => {
    const onChange = vi.fn();
    const { rerender } = render(view({ html: "<p>same</p>", onChange }));
    rerender(view({ html: "<p>same</p>", onChange: vi.fn(), editable: true }));
    rerender(view({ html: "<p>same</p>", onChange: vi.fn(), editable: false }));
    expect(mounts).toHaveLength(1);
    expect(live()).toHaveLength(1);
  });

  it("stored heights are clamped on read", () => {
    const { container, rerender } = render(view({ height: 5 }));
    const box = () => container.querySelector<HTMLElement>("[data-frame-box]")!;
    expect(box().style.height).toBe("80px");
    rerender(view({ height: "tall" }));
    expect(box().style.height).toBe("320px");
    rerender(view({ height: 99_999 }));
    expect(box().style.height).toBe("2000px");
  });
});

describe("FrameView source editor", () => {
  it("commits the draft on Esc and on blur, and only when it changed", () => {
    const onChange = vi.fn();
    render(view({ html: "<p>a</p>", onChange }));
    fireEvent.click(screen.getByRole("button", { name: "Edit HTML source" }));
    const textarea = screen.getByRole("textbox", { name: "HTML source" });
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).toBeNull();

    fireEvent.click(screen.getByRole("button", { name: "Edit HTML source" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "<p>b</p>" } });
    fireEvent.blur(screen.getByRole("textbox"));
    expect(onChange).toHaveBeenCalledExactlyOnceWith("<p>b</p>");
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("commit is refused over the cap and the textarea stays open", () => {
    const onChange = vi.fn();
    render(view({ html: "<p>a</p>", onChange }));
    fireEvent.click(screen.getByRole("button", { name: "Edit HTML source" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: OVER_CAP } });
    fireEvent.blur(screen.getByRole("textbox"));
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toBeInTheDocument();
    expect(screen.getByText("Over the 128 KB limit (128.1 KB). Shorten it to save.")).toBeInTheDocument();

    fireEvent.change(screen.getByRole("textbox"), { target: { value: "<p>short</p>" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(onChange).toHaveBeenCalledExactlyOnceWith("<p>short</p>");
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("one byte over the cap never reads as the limit itself", async () => {
    expect(new TextEncoder().encode(OVER_CAP).byteLength).toBe(131_073);
    for (const [language, text] of [
      ["en", "Over the 128 KB limit (128.1 KB). Shorten it to save."],
      ["zh-TW", "超過 128 KB 的上限（目前 128.1 KB），縮短後才能儲存。"],
    ] as const) {
      await act(() => i18n.changeLanguage(language));
      const { unmount } = render(view({ html: OVER_CAP }));
      fireEvent.click(screen.getByRole("button", { name: language === "en" ? "Edit HTML source" : "編輯 HTML 原始碼" }));
      expect(screen.getByRole("alert")).toHaveTextContent(text);
      unmount();
    }
  });

  it("Esc during an input-method composition neither closes nor commits", () => {
    const onChange = vi.fn();
    render(view({ html: "<p>a</p>", onChange }));
    fireEvent.click(screen.getByRole("button", { name: "Edit HTML source" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "<p>b</p>" } });
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape", isComposing: true });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.getByRole("textbox")).toBeInTheDocument();
  });

  it("an over-cap source that arrived from the document can be opened and closed unchanged without writing", () => {
    const onChange = vi.fn();
    render(view({ html: OVER_CAP, onChange }));
    fireEvent.click(screen.getByRole("button", { name: "Edit HTML source" }));
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("size count shows above 80 %", () => {
    render(view({ html: "<p>a</p>" }));
    fireEvent.click(screen.getByRole("button", { name: "Edit HTML source" }));
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "a".repeat(Math.floor(FRAME_HTML_MAX_BYTES * 0.8)) } });
    expect(screen.queryByText(/ of 128 KB$/)).toBeNull();
    fireEvent.change(screen.getByRole("textbox"), { target: { value: "a".repeat(Math.floor(FRAME_HTML_MAX_BYTES * 0.8) + 1) } });
    expect(screen.getByText("102.4 KB of 128 KB")).toBeInTheDocument();
  });

  it("no frame is mounted while the source is open, and closing it mounts one", () => {
    render(view({ html: "<p>a</p>" }));
    const first = last();
    fireEvent.click(screen.getByRole("button", { name: "Edit HTML source" }));
    expect(first.destroy).toHaveBeenCalledTimes(1);
    expect(live()).toHaveLength(0);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(live()).toHaveLength(1);
  });

  it("read-only has no Edit and no handle", () => {
    const onChange = vi.fn();
    render(view({ editable: false, onChange }));
    report("shown");
    expect(screen.queryByRole("button", { name: "Edit HTML source" })).toBeNull();
    expect(screen.queryByRole("separator")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Show source" }));
    const textarea = screen.getByRole("textbox", { name: "HTML source" });
    expect(textarea).toHaveAttribute("readonly");
    fireEvent.change(textarea, { target: { value: "<p>changed</p>" } });
    fireEvent.keyDown(textarea, { key: "Escape" });
    expect(onChange).not.toHaveBeenCalled();
    expect(screen.queryByRole("textbox")).toBeNull();
  });

  it("an open-by-itself request is ignored when the editor is read-only", () => {
    const { container } = render(<FrameView html="<p>hi</p>" height={320} editable={false} initiallyEditing onChange={vi.fn()} onResize={vi.fn()} />);
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(stateOf(container)).not.toBe("editing");
  });

  it("an open-by-itself request opens the source editor when the editor is editable", () => {
    const { container } = render(<FrameView html="" height={320} editable initiallyEditing onChange={vi.fn()} onResize={vi.fn()} />);
    expect(screen.getByRole("textbox", { name: "HTML source" })).toBeInTheDocument();
    expect(stateOf(container)).toBe("editing");
  });
});

describe("FrameView resize", () => {
  it("resize clamps and commits once per drag", () => {
    const onResize = vi.fn();
    const { container } = render(view({ height: 320, onResize }));
    report("shown");
    const handle = screen.getByRole("separator", { name: "Frame height" });
    expect(handle).toHaveAttribute("aria-orientation", "horizontal");
    expect(handle).toHaveAttribute("aria-valuenow", "320");
    expect(handle).toHaveAttribute("aria-valuemin", "80");
    expect(handle).toHaveAttribute("aria-valuemax", "2000");
    const box = container.querySelector<HTMLElement>("[data-frame-box]")!;

    fireEvent.pointerDown(handle, { button: 0, clientY: 100, pointerId: 1 });
    expect(Element.prototype.setPointerCapture).toHaveBeenCalledWith(1);
    expect(box.querySelector("[data-frame-host]")).toHaveClass("pointer-events-none");
    fireEvent.pointerMove(handle, { clientY: 150, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientY: 300, pointerId: 1 });
    expect(box.style.height).toBe("520px");
    fireEvent.pointerMove(handle, { clientY: -5000, pointerId: 1 });
    expect(box.style.height).toBe("80px");
    expect(onResize).not.toHaveBeenCalled();
    fireEvent.pointerUp(handle, { clientY: -5000, pointerId: 1 });
    fireEvent.lostPointerCapture(handle, { pointerId: 1 });
    expect(onResize).toHaveBeenCalledExactlyOnceWith(80);
    expect(box.querySelector("[data-frame-host]")).not.toHaveClass("pointer-events-none");
    expect(mounts).toHaveLength(1);
  });

  it("a drag that ends where it started commits nothing", () => {
    const onResize = vi.fn();
    render(view({ onResize }));
    const handle = screen.getByRole("separator");
    fireEvent.pointerDown(handle, { button: 0, clientY: 100, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientY: 140, pointerId: 1 });
    fireEvent.pointerMove(handle, { clientY: 100, pointerId: 1 });
    fireEvent.pointerUp(handle, { clientY: 100, pointerId: 1 });
    expect(onResize).not.toHaveBeenCalled();
  });

  it("ArrowUp commits +16", () => {
    const onResize = vi.fn();
    render(view({ height: 320, onResize }));
    const handle = screen.getByRole("separator");
    expect(handle.tabIndex).toBe(0);
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(onResize).toHaveBeenLastCalledWith(320 + FRAME_RESIZE_STEP);
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(onResize).toHaveBeenLastCalledWith(320 - FRAME_RESIZE_STEP);
    expect(onResize).toHaveBeenCalledTimes(2);
    expect(FRAME_RESIZE_STEP).toBe(16);
  });

  it("arrow keys at the limits commit nothing", () => {
    const onResize = vi.fn();
    const { rerender } = render(view({ height: 2000, onResize }));
    fireEvent.keyDown(screen.getByRole("separator"), { key: "ArrowUp" });
    rerender(view({ height: 80, onResize }));
    fireEvent.keyDown(screen.getByRole("separator"), { key: "ArrowDown" });
    expect(onResize).not.toHaveBeenCalled();
  });
});

const SCRIPT = "<p id=out>static</p><script>out.textContent='ran'</script>";
const SCRIPT_2 = "<p id=out>other</p><script>out.textContent='other'</script>";

function runButton(): HTMLElement | null {
  return screen.queryByRole("button", { name: "Run the scripts in this frame" });
}

function stopButton(): HTMLElement | null {
  return screen.queryByRole("button", { name: "Stop the scripts in this frame" });
}

function statusText(container: HTMLElement): string {
  return container.querySelector("[role='status']")?.textContent ?? "";
}

/** The site's answer is in the cache, and every later request gets the same answer. */
function knownConfig(policy: FrameScriptsPolicy | undefined | string): void {
  queryClient.setQueryData(AUTH_CONFIG_QUERY_KEY, authConfig(policy));
  apiMock.mockImplementation(() => Promise.resolve(authConfig(policy)));
}

async function flush(): Promise<void> {
  await act(async () => {
    await new Promise((resolve) => setTimeout(resolve, 0));
  });
}

async function press(button: HTMLElement | null): Promise<void> {
  if (button === null) throw new Error("no such button");
  await act(async () => {
    fireEvent.click(button);
  });
  await flush();
}

function shownStatic(props: Props = {}) {
  const rendered = render(view({ html: SCRIPT, ...props }));
  report("shown");
  return rendered;
}

async function startRunning(props: Props = {}) {
  const rendered = shownStatic(props);
  await press(runButton());
  const run = last();
  expect(run.options.mode).toBe("run");
  report("shown", run, "run");
  expect(stateOf(rendered.container)).toBe("running");
  return { ...rendered, run };
}

function runMounts(): FakeMount[] {
  return mounts.filter((mount) => mount.options.mode === "run");
}

describe("FrameView Run offer", () => {
  it("Run shows only for executable source when allowed and fetched", async () => {
    knownConfig("members");
    const plain = render(view({ html: "<p>plain</p>" }));
    report("shown");
    expect(runButton()).toBeNull();
    plain.unmount();

    for (const editable of [true, false]) {
      const { container, unmount } = render(view({ html: SCRIPT, editable }));
      expect(stateOf(container)).toBe("pending");
      expect(runButton()).toBeNull();
      report("shown");
      const run = runButton();
      expect(run).not.toBeNull();
      expect(run!.tagName).toBe("BUTTON");
      expect(run).toHaveAttribute("type", "button");
      expect(run).toHaveTextContent("Run");
      expect(screen.queryByText("Scripts off")).toBeNull();
      expect(last().options.title).toBe("HTML frame");
      unmount();
    }
  });

  it("Run hidden while config loads or errors", async () => {
    const loading = shownStatic();
    expect(runButton()).toBeNull();
    expect(screen.getByText("Scripts off")).toBeInTheDocument();
    expect(last().options.title).toBe("HTML frame — scripts don't run here");
    loading.unmount();

    apiMock.mockImplementation(() => Promise.reject(new Error("offline")));
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const failed = shownStatic();
    await flush();
    expect(runButton()).toBeNull();
    expect(screen.getByText("Scripts off")).toBeInTheDocument();
    failed.unmount();

    // A cached answer that a later request fails to confirm is not trusted either.
    queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(AUTH_CONFIG_QUERY_KEY, authConfig("members"));
    apiMock.mockClear();
    apiMock.mockImplementation(() => Promise.reject(new Error("offline")));
    shownStatic();
    expect(runButton()).not.toBeNull();
    await waitFor(() => expect(runButton()).toBeNull());
    expect(configCalls()).toBe(1);
  });

  it("member context with members shows Run, public context with members does not", () => {
    knownConfig("members");
    const member = shownStatic();
    expect(runButton()).not.toBeNull();
    member.unmount();

    runContext = "public";
    shownStatic();
    expect(runButton()).toBeNull();
    expect(screen.getByText("Scripts off")).toBeInTheDocument();
  });

  it("public context with everyone shows Run", () => {
    knownConfig("everyone");
    runContext = "public";
    shownStatic({ editable: false });
    expect(runButton()).not.toBeNull();
  });

  it("none context never shows Run", () => {
    for (const context of ["none", undefined] as const) {
      for (const policy of ["off", "members", "everyone"] as const) {
        runContext = context;
        knownConfig(policy);
        const { unmount } = shownStatic({ editable: false });
        expect(runButton(), `${String(context)} ${policy}`).toBeNull();
        expect(screen.getByText("Scripts off")).toBeInTheDocument();
        unmount();
      }
    }
  });

  it.each([
    ["member", "off", false],
    ["member", "members", true],
    ["member", "everyone", true],
    ["member", undefined, false],
    ["member", "bogus", false],
    ["public", "off", false],
    ["public", "members", false],
    ["public", "everyone", true],
    ["public", undefined, false],
    ["public", "bogus", false],
    ["none", "everyone", false],
  ] as const)("context %s with policy %s offers Run: %s", (context, policy, offered) => {
    runContext = context;
    knownConfig(policy);
    shownStatic();
    expect(runButton() !== null).toBe(offered);
    expect(screen.queryByText("Scripts off") !== null).toBe(!offered);
  });

  it("Run never takes the focus, so a key typed in the note cannot press it", async () => {
    knownConfig("members");
    const outside = document.body.appendChild(document.createElement("textarea"));
    outside.focus();
    shownStatic();
    await flush();
    expect(runButton()).not.toBeNull();
    expect(document.activeElement).toBe(outside);
    outside.remove();
  });

  it("a block rendered outside the app's providers shows static with no Run and asks nothing", async () => {
    knownConfig("everyone");
    const { container } = renderInto(view({ html: SCRIPT }));
    report("shown");
    await flush();
    expect(stateOf(container)).toBe("static");
    expect(runButton()).toBeNull();
    expect(screen.getByText("Scripts off")).toBeInTheDocument();
    expect(configCalls()).toBe(0);
  });

  it("plain source does not fetch auth config", async () => {
    const plain = render(view({ html: "<style>p{color:red}</style><p>x</p>" }));
    report("shown");
    await flush();
    expect(configCalls()).toBe(0);
    plain.unmount();

    render(view({ html: SCRIPT }));
    await flush();
    expect(configCalls()).toBe(1);
  });

  it("Run and Stop are buttons in the block's focus order, named in both languages", async () => {
    knownConfig("members");
    await act(() => i18n.changeLanguage("zh-TW"));
    const { container } = shownStatic();
    const run = screen.getByRole("button", { name: "執行這個區塊裡的程式" });
    expect(run).toHaveTextContent("執行");
    expect(run).not.toHaveAttribute("tabindex");
    expect(run.className).toMatch(/pointer-coarse:/);
    const edit = screen.getByRole("button", { name: "編輯 HTML 原始碼" });
    expect(run.compareDocumentPosition(edit) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    await press(run);
    report("shown", last(), "run");
    const stop = screen.getByRole("button", { name: "停止這個區塊裡的程式" });
    expect(stop).toHaveTextContent("停止");
    expect(stop.className).toMatch(/pointer-coarse:/);
    expect(statusText(container)).toBe("程式執行中");
  });
});

describe("FrameView pressing Run", () => {
  it("Run refetches config and mounts a run frame", async () => {
    knownConfig("members");
    const onChange = vi.fn();
    const onResize = vi.fn();
    const setItem = vi.spyOn(Storage.prototype, "setItem");
    const url = window.location.href;
    const { container } = shownStatic({ onChange, onResize });
    await flush();
    const staticMount = last();
    const before = configCalls();
    const answer = deferred<AuthConfigDto>();
    apiMock.mockImplementation(() => answer.promise);

    await press(runButton());
    expect(configCalls()).toBe(before + 1);
    expect(runMounts()).toHaveLength(0);
    expect(staticMount.destroy).not.toHaveBeenCalled();

    await act(async () => answer.resolve(authConfig("members")));
    await flush();
    expect(staticMount.destroy).toHaveBeenCalledTimes(1);
    const run = last();
    expect(run.options).toMatchObject({ html: SCRIPT, mode: "run", title: "HTML frame" });
    expect(live()).toEqual([run]);
    expect(stopButton()).not.toBeNull();

    report("shown", run, "run");
    expect(stateOf(container)).toBe("running");
    expect(statusText(container)).toBe("Scripts running");
    expect(stopButton()).not.toBeNull();
    expect(runButton()).toBeNull();
    expect(onChange).not.toHaveBeenCalled();
    expect(onResize).not.toHaveBeenCalled();
    expect(setItem).not.toHaveBeenCalled();
    expect(window.location.href).toBe(url);
    setItem.mockRestore();
  });

  it("Run is aborted when html changes during the refetch", async () => {
    knownConfig("members");
    for (const sources of [[SCRIPT_2], [SCRIPT_2, SCRIPT]]) {
      const { rerender, unmount } = shownStatic();
      const answer = deferred<AuthConfigDto>();
      apiMock.mockImplementation(() => answer.promise);
      await press(runButton());
      for (const html of sources) rerender(view({ html }));
      await act(async () => answer.resolve(authConfig("members")));
      await flush();
      expect(runMounts()).toHaveLength(0);
      expect(last().options).toMatchObject({ html: sources.at(-1), mode: "static" });
      unmount();
      mounts.length = 0;
      knownConfig("members");
    }
  });

  it("Run is aborted when Edit is pressed or the view unmounts during the refetch", async () => {
    knownConfig("members");
    const first = shownStatic();
    let answer = deferred<AuthConfigDto>();
    apiMock.mockImplementation(() => answer.promise);
    await press(runButton());
    fireEvent.click(screen.getByRole("button", { name: "Edit HTML source" }));
    await act(async () => answer.resolve(authConfig("members")));
    await flush();
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    expect(runMounts()).toHaveLength(0);
    expect(last().options.mode).toBe("static");
    first.unmount();

    // The source editor opened and closed unchanged before the answer: the frame mounted after it is not the one Run was pressed on.
    const reopened = shownStatic();
    answer = deferred<AuthConfigDto>();
    apiMock.mockImplementation(() => answer.promise);
    await press(runButton());
    fireEvent.click(screen.getByRole("button", { name: "Edit HTML source" }));
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    report("shown");
    await act(async () => answer.resolve(authConfig("members")));
    await flush();
    expect(runMounts()).toHaveLength(0);
    reopened.unmount();

    const second = shownStatic();
    answer = deferred<AuthConfigDto>();
    apiMock.mockImplementation(() => answer.promise);
    await press(runButton());
    const count = mounts.length;
    second.unmount();
    await act(async () => answer.resolve(authConfig("members")));
    await flush();
    expect(mounts).toHaveLength(count);
    expect(runMounts()).toHaveLength(0);
  });

  it("Run is dropped when the refetch says off", async () => {
    knownConfig("members");
    const { container } = shownStatic();
    apiMock.mockImplementation(() => Promise.resolve(authConfig("off")));
    await press(runButton());
    expect(runMounts()).toHaveLength(0);
    expect(runButton()).toBeNull();
    // The frame's title now says scripts don't run, and an iframe's title is set once, so a new static frame is mounted.
    expect(last().options).toMatchObject({ mode: "static", title: "HTML frame — scripts don't run here" });
    report("shown");
    expect(stateOf(container)).toBe("static");
    expect(runButton()).toBeNull();
    expect(screen.getByText("Scripts off")).toBeInTheDocument();
  });

  it("a refetch that fails on Run runs nothing", async () => {
    knownConfig("members");
    shownStatic();
    apiMock.mockImplementation(() => Promise.reject(new Error("offline")));
    await press(runButton());
    expect(runMounts()).toHaveLength(0);
    expect(runButton()).toBeNull();
  });

  it("a press whose request a later press supersedes runs nothing and keeps its button", async () => {
    knownConfig("members");
    render(view({ html: SCRIPT }));
    report("shown");
    const firstMount = last();
    render(view({ html: SCRIPT_2 }));
    report("shown");
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    apiMock.mockImplementation(async () => {
      await gate;
      return authConfig("members");
    });
    const [firstRun, secondRun] = screen.getAllByRole("button", { name: "Run the scripts in this frame" });
    await press(firstRun!);
    await press(secondRun!);
    await act(async () => release());
    await flush();
    expect(runMounts().map((mount) => mount.options.html)).toEqual([SCRIPT_2]);
    expect(firstMount.destroy).not.toHaveBeenCalled();
    expect(screen.getAllByRole("button", { name: "Run the scripts in this frame" })).toHaveLength(1);
  });

  it("pressing Run twice while the refetch is pending mounts one run frame", async () => {
    knownConfig("members");
    shownStatic();
    const answer = deferred<AuthConfigDto>();
    apiMock.mockImplementation(() => answer.promise);
    const button = runButton()!;
    await press(button);
    await press(button);
    await act(async () => answer.resolve(authConfig("members")));
    await flush();
    expect(runMounts()).toHaveLength(1);
  });

  it("host answering static shows the site-off note", async () => {
    knownConfig("members");
    const { container } = shownStatic();
    await press(runButton());
    report("shown", last(), "static");
    expect(stateOf(container)).toBe("static");
    expect(screen.getAllByText("Scripts are turned off on this site.")).toHaveLength(2);
    expect(statusText(container)).toBe("Scripts are turned off on this site.");
    expect(runButton()).toBeNull();
    expect(stopButton()).toBeNull();
    expect(screen.queryByText("Scripts off")).toBeNull();
  });
});

describe("FrameView running", () => {
  it("running drops to static on html change, Stop, setting change, Edit and DOM move", async () => {
    const backToStatic = (run: FakeMount, html = SCRIPT) => {
      expect(run.destroy).toHaveBeenCalledTimes(1);
      expect(live()).toHaveLength(1);
      expect(last().options).toMatchObject({ html, mode: "static" });
    };
    knownConfig("members");

    const changed = await startRunning();
    changed.rerender(view({ html: SCRIPT_2 }));
    expect(runMounts().filter((mount) => mount.options.html === SCRIPT_2)).toHaveLength(0);
    backToStatic(changed.run, SCRIPT_2);
    report("shown");
    expect(stateOf(changed.container)).toBe("static");
    expect(runButton()).not.toBeNull();
    changed.unmount();

    const stopped = await startRunning();
    fireEvent.click(stopButton()!);
    backToStatic(stopped.run);
    expect(statusText(stopped.container)).toBe("Scripts stopped");
    report("shown");
    expect(runButton()).not.toBeNull();
    stopped.unmount();

    const turnedOff = await startRunning();
    queryClient.setQueryData(AUTH_CONFIG_QUERY_KEY, authConfig("off"));
    await flush();
    backToStatic(turnedOff.run);
    report("shown");
    expect(runButton()).toBeNull();
    turnedOff.unmount();

    knownConfig("members");
    const unknown = await startRunning();
    apiMock.mockImplementation(() => Promise.reject(new Error("offline")));
    await act(() => queryClient.refetchQueries({ queryKey: AUTH_CONFIG_QUERY_KEY }));
    await flush();
    backToStatic(unknown.run);
    unknown.unmount();

    knownConfig("members");
    const edited = await startRunning();
    fireEvent.click(screen.getByRole("button", { name: "Edit HTML source" }));
    expect(edited.run.destroy).toHaveBeenCalledTimes(1);
    expect(live()).toHaveLength(0);
    fireEvent.keyDown(screen.getByRole("textbox"), { key: "Escape" });
    backToStatic(edited.run);
    edited.unmount();

    const moved = await startRunning();
    // What the element reports when it is moved in the DOM and has to load a static frame.
    act(() => moved.run.options.onState("loading", "static"));
    backToStatic(moved.run);
    report("shown");
    expect(runButton()).not.toBeNull();
    moved.unmount();
  });

  it("a run frame that stops or fails itself comes back static with Show again", async () => {
    knownConfig("members");
    for (const ended of ["stopped", "failed"] as const) {
      const { container, run, unmount } = await startRunning();
      report(ended, run, "run");
      expect(stateOf(container)).toBe(ended === "stopped" ? "stopped" : "hostFailed");
      expect(stopButton()).toBeNull();
      fireEvent.click(screen.getByRole("button", { name: "Show again" }));
      expect(last().options.mode).toBe("static");
      unmount();
    }
  });

  it("height change keeps running", async () => {
    knownConfig("members");
    const { container, rerender, run } = await startRunning({ height: 320 });
    const count = mounts.length;
    rerender(view({ html: SCRIPT, height: 500 }));
    expect(mounts).toHaveLength(count);
    expect(run.destroy).not.toHaveBeenCalled();
    expect(stateOf(container)).toBe("running");
    expect(last().container.closest<HTMLElement>("[data-frame-box]")!.style.height).toBe("500px");
  });

  it("a remount starts static", async () => {
    knownConfig("members");
    const { unmount } = await startRunning();
    unmount();
    const { container } = render(view({ html: SCRIPT }));
    expect(last().options.mode).toBe("static");
    report("shown");
    expect(stateOf(container)).toBe("static");
    expect(runMounts()).toHaveLength(1);
  });
});
