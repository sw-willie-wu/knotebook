import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import { FRAME_HTML_MAX_BYTES } from "@knotebook/shared";
import type { SandboxFrameOptions, SandboxFrameState } from "@/lib/sandbox-frame";

// The real module needs a browser to load /frame-host; here only the view's states, controls and mount discipline are tested.
interface FakeMount {
  container: HTMLElement;
  options: SandboxFrameOptions;
  destroy: ReturnType<typeof vi.fn>;
}
const mounts = vi.hoisted(() => [] as FakeMount[]);

vi.mock("@/lib/sandbox-frame", async (importOriginal) => {
  const actual = await importOriginal<typeof import("@/lib/sandbox-frame")>();
  return {
    ...actual,
    mountSandboxFrame: vi.fn((container: HTMLElement, options: SandboxFrameOptions) => {
      const mount: FakeMount = { container, options, destroy: vi.fn() };
      mounts.push(mount);
      // The real module reports "loading" synchronously when the container is connected.
      options.onState("loading", "static");
      return { destroy: mount.destroy };
    }),
  };
});

const i18n = (await import("@/i18n")).default;
const { FrameView, FRAME_RESIZE_STEP } = await import("./FrameView");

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
});

afterEach(() => {
  vi.unstubAllGlobals();
  delete (Element.prototype as Partial<Element>).setPointerCapture;
});

function live(): FakeMount[] {
  return mounts.filter((mount) => mount.destroy.mock.calls.length === 0);
}

function last(): FakeMount {
  const mount = mounts.at(-1);
  if (mount === undefined) throw new Error("nothing was mounted");
  return mount;
}

function report(state: SandboxFrameState, mount = last()): void {
  act(() => mount.options.onState(state, "static"));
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
