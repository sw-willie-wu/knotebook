import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, render, screen } from "@testing-library/react";
import { StrictMode, type ReactNode } from "react";
import i18n from "@/i18n";
import { PhoneBrowseContext, type PhoneBrowseState } from "@/lib/phone-list";
import { stubLayoutTier } from "@/test/layout-tier";
import { loadFilePreview } from "./file-preview-chunk";
import { FilePreviewLayer } from "./FilePreviewLayer";
import { setPendingFileTarget, takePendingFileTarget, type PendingFileTarget } from "./pending-target";

/** A file block as the editor renders it: the outer block, its row, and the name link `upload-block-status.ts` adds. */
function fileBlock(id: string, name: string, href: string): HTMLDivElement {
  const outer = document.createElement("div");
  outer.className = "bn-block-outer";
  outer.dataset.id = id;
  const row = document.createElement("div");
  row.className = "bn-block";
  const content = document.createElement("div");
  content.className = "bn-block-content";
  content.dataset.contentType = "file";
  const nameEl = document.createElement("div");
  nameEl.className = "bn-file-name";
  const a = document.createElement("a");
  a.href = href;
  a.target = "_blank";
  a.rel = "noopener";
  a.textContent = name;
  nameEl.append(a);
  content.append(nameEl);
  row.append(content);
  outer.append(row);
  return outer;
}

function collapsedToggle(id: string, child: HTMLElement): HTMLDivElement {
  const outer = document.createElement("div");
  outer.className = "bn-block-outer";
  outer.dataset.id = id;
  outer.innerHTML = '<div class="bn-block"><div class="bn-block-content" data-content-type="toggleListItem"><div class="bn-toggle-wrapper" data-show-children="false"><button class="bn-toggle-button"></button></div></div><div class="bn-block-group"></div></div>';
  outer.querySelector(".bn-block-group")!.append(child);
  return outer;
}

function editorRoot(...blocks: HTMLElement[]): HTMLDivElement {
  const container = document.createElement("div");
  container.append(...blocks);
  document.body.append(container);
  return container;
}

function target(over: Partial<PendingFileTarget> = {}): PendingFileTarget {
  return { noteId: "n1", file: { upload: "u1" }, kind: "page", number: 3, ...over };
}

const flash = (id: string) => document.querySelector(`[data-anchor-flash="${id}"]`);

async function settle(): Promise<void> {
  await act(async () => {});
  await act(async () => {});
}

let scrolled: string[] = [];
const originalScrollIntoView = Element.prototype.scrollIntoView;
const RealMutationObserver = globalThis.MutationObserver;
let observers: Array<{ disconnected: boolean }> = [];

beforeEach(async () => {
  await i18n.changeLanguage("en");
  await loadFilePreview();
  scrolled = [];
  Element.prototype.scrollIntoView = function (this: Element) {
    scrolled.push(this.getAttribute("data-id") ?? "");
  };
  observers = [];
  vi.stubGlobal(
    "MutationObserver",
    class extends RealMutationObserver {
      disconnected = false;
      constructor(callback: MutationCallback) {
        super(callback);
        observers.push(this);
      }
      override disconnect() {
        this.disconnected = true;
        super.disconnect();
      }
    },
  );
});

afterEach(() => {
  setPendingFileTarget(null);
  cleanup();
  document.body.innerHTML = "";
  Element.prototype.scrollIntoView = originalScrollIntoView;
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("a waiting attachment target", () => {
  it("a PDF target opens the viewer with the page in the frame address", async () => {
    const container = editorRoot(fileBlock("b1", "spec.pdf", "/api/uploads/u1"));
    setPendingFileTarget(target());
    render(<FilePreviewLayer container={container} pendingFor="n1" />);
    const dialog = await screen.findByRole("dialog", { name: "spec.pdf" });
    expect(dialog.querySelector("iframe")!.getAttribute("src")).toMatch(/#page=3$/);
    expect(takePendingFileTarget("n1", "upload")).toBeNull();
  });

  it("the block is scrolled to and flashed", async () => {
    const container = editorRoot(fileBlock("b0", "other.txt", "/api/uploads/u0"), fileBlock("b1", "spec.pdf", "/api/uploads/u1"));
    setPendingFileTarget(target());
    render(<FilePreviewLayer container={container} pendingFor="n1" />);
    expect(scrolled).toEqual(["b1"]);
    expect(flash("b1")).not.toBeNull();
    await screen.findByRole("dialog", { name: "spec.pdf" });
  });

  it("a link that appears after the editor renders is still found", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const container = editorRoot();
    setPendingFileTarget(target());
    render(<FilePreviewLayer container={container} pendingFor="n1" />);
    await act(async () => {
      vi.advanceTimersByTime(2_000);
    });
    container.append(fileBlock("b1", "spec.pdf", "/api/uploads/u1"));
    await settle();
    expect(scrolled).toEqual(["b1"]);
    expect(flash("b1")).not.toBeNull();
    expect(screen.getByRole("dialog", { name: "spec.pdf" }).querySelector("iframe")!.getAttribute("src")).toMatch(/#page=3$/);
  });

  it("after the wait nothing happens, even if the link appears later", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const container = editorRoot();
    setPendingFileTarget(target());
    render(<FilePreviewLayer container={container} pendingFor="n1" />);
    await act(async () => {
      vi.advanceTimersByTime(6_000);
    });
    container.append(fileBlock("b1", "spec.pdf", "/api/uploads/u1"));
    await settle();
    expect(scrolled).toEqual([]);
    expect(flash("b1")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(observers.every((o) => o.disconnected)).toBe(true);
  });

  it("phone: a PDF target only scrolls to the block", async () => {
    stubLayoutTier("phone");
    const container = editorRoot(fileBlock("b1", "spec.pdf", "/api/uploads/u1"));
    setPendingFileTarget(target());
    render(<FilePreviewLayer container={container} pendingFor="n1" />);
    await settle();
    expect(scrolled).toEqual(["b1"]);
    expect(flash("b1")).not.toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each(["slide", "sheet", "section"] as const)("a %s target only scrolls to the block", async (kind) => {
    const container = editorRoot(fileBlock("b1", "spec.pdf", "/api/uploads/u1"));
    setPendingFileTarget(target({ kind, number: 2 }));
    render(<FilePreviewLayer container={container} pendingFor="n1" />);
    await settle();
    expect(scrolled).toEqual(["b1"]);
    expect(flash("b1")).not.toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it.each(["slides.pptx", "notes.txt", "spec"])("a page target on a block named %s only scrolls", async (name) => {
    const container = editorRoot(fileBlock("b1", name, "/api/uploads/u1"));
    setPendingFileTarget(target());
    render(<FilePreviewLayer container={container} pendingFor="n1" />);
    await settle();
    expect(scrolled).toEqual(["b1"]);
    expect(flash("b1")).not.toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("the link of another upload is not used", async () => {
    const container = editorRoot(fileBlock("b2", "spec.pdf", "/api/uploads/u2"), fileBlock("b10", "spec.pdf", "/api/uploads/u10"));
    setPendingFileTarget(target());
    render(<FilePreviewLayer container={container} pendingFor="n1" />);
    await settle();
    expect(scrolled).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("upload ids match case-insensitively", async () => {
    const container = editorRoot(fileBlock("b1", "spec.pdf", "/api/uploads/ABC-1"));
    setPendingFileTarget(target({ file: { upload: "abc-1" } }));
    render(<FilePreviewLayer container={container} pendingFor="n1" />);
    expect(scrolled).toEqual(["b1"]);
    await screen.findByRole("dialog", { name: "spec.pdf" });
  });

  it("a target for another note is left for that note", async () => {
    const container = editorRoot(fileBlock("b1", "spec.pdf", "/api/uploads/u1"));
    setPendingFileTarget(target({ noteId: "n2" }));
    render(<FilePreviewLayer container={container} pendingFor="n1" />);
    await settle();
    expect(scrolled).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(takePendingFileTarget("n2", "upload")).toMatchObject({ file: { upload: "u1" } });
  });

  it("a target older than the max age is dropped", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const container = editorRoot(fileBlock("b1", "spec.pdf", "/api/uploads/u1"));
    setPendingFileTarget(target());
    vi.advanceTimersByTime(16_000);
    render(<FilePreviewLayer container={container} pendingFor="n1" />);
    await settle();
    expect(scrolled).toEqual([]);
    expect(flash("b1")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("a layer without pendingFor never takes a target", async () => {
    const container = editorRoot(fileBlock("b1", "spec.pdf", "/api/uploads/u1"));
    setPendingFileTarget(target());
    render(<FilePreviewLayer container={container} />);
    await settle();
    setPendingFileTarget(target({ number: 4 }));
    await settle();
    expect(scrolled).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(takePendingFileTarget("n1", "upload")).toMatchObject({ number: 4 });
  });

  it("phone: a target set while the search layer is open is taken only after it closes", async () => {
    stubLayoutTier("phone");
    const browse = (searchOpen: boolean): PhoneBrowseState => ({ openSearch: () => {}, searchOpen, createNote: async () => {} });
    const wrap = (searchOpen: boolean, child: ReactNode) => <PhoneBrowseContext.Provider value={browse(searchOpen)}>{child}</PhoneBrowseContext.Provider>;
    const container = editorRoot(fileBlock("b1", "notes.txt", "/api/uploads/u1"));
    const { rerender } = render(wrap(true, <FilePreviewLayer container={container} pendingFor="n1" />));
    act(() => setPendingFileTarget(target({ kind: "section", number: 1 })));
    await settle();
    expect(scrolled).toEqual([]);
    expect(flash("b1")).toBeNull();

    rerender(wrap(false, <FilePreviewLayer container={container} pendingFor="n1" />));
    expect(scrolled).toEqual(["b1"]);
    expect(flash("b1")).not.toBeNull();
    expect(takePendingFileTarget("n1", "upload")).toBeNull();
  });

  it("a target set while the note is open is taken at once", () => {
    const container = editorRoot(fileBlock("b1", "notes.txt", "/api/uploads/u1"));
    render(<FilePreviewLayer container={container} pendingFor="n1" />);
    setPendingFileTarget(target({ kind: "section", number: 1 }));
    expect(scrolled).toEqual(["b1"]);
    expect(flash("b1")).not.toBeNull();
    expect(takePendingFileTarget("n1", "upload")).toBeNull();
  });

  it("any notification cancels the running job, a null one included", async () => {
    const container = editorRoot();
    render(<FilePreviewLayer container={container} pendingFor="n1" />);
    act(() => setPendingFileTarget(target()));
    expect(observers.some((o) => !o.disconnected)).toBe(true);
    act(() => setPendingFileTarget(null));
    container.append(fileBlock("b1", "spec.pdf", "/api/uploads/u1"));
    await settle();
    expect(scrolled).toEqual([]);
    expect(flash("b1")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(observers.every((o) => o.disconnected)).toBe(true);
  });

  it("a block inside a collapsed toggle is left alone", async () => {
    const container = editorRoot(collapsedToggle("t1", fileBlock("b1", "spec.pdf", "/api/uploads/u1")));
    setPendingFileTarget(target());
    render(<FilePreviewLayer container={container} pendingFor="n1" />);
    await settle();
    expect(scrolled).toEqual([]);
    expect(flash("b1")).toBeNull();
    expect(flash("t1")).toBeNull();
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("under StrictMode the target taken by the first effect run is still opened", async () => {
    const container = editorRoot();
    setPendingFileTarget(target());
    render(
      <StrictMode>
        <FilePreviewLayer container={container} pendingFor="n1" />
      </StrictMode>,
    );
    container.append(fileBlock("b1", "spec.pdf", "/api/uploads/u1"));
    await settle();
    expect(scrolled).toEqual(["b1"]);
    expect(flash("b1")).not.toBeNull();
    expect(screen.getByRole("dialog", { name: "spec.pdf" }).querySelector("iframe")!.getAttribute("src")).toMatch(/#page=3$/);
  });

  it("a job resumed on a new container keeps the wait it started with", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
    const first = editorRoot();
    const second = editorRoot();
    setPendingFileTarget(target({ kind: "section" }));
    const { rerender } = render(<FilePreviewLayer container={first} pendingFor="n1" />);
    await act(async () => {
      vi.advanceTimersByTime(3_000);
    });
    rerender(<FilePreviewLayer container={second} pendingFor="n1" />);
    second.append(fileBlock("b1", "notes.txt", "/api/uploads/u1"));
    await settle();
    expect(scrolled).toEqual(["b1"]);

    scrolled = [];
    setPendingFileTarget(target({ kind: "section", file: { upload: "u2" } }));
    await act(async () => {
      vi.advanceTimersByTime(3_000);
    });
    rerender(<FilePreviewLayer container={first} pendingFor="n1" />);
    await act(async () => {
      vi.advanceTimersByTime(3_000);
    });
    first.append(fileBlock("b2", "notes.txt", "/api/uploads/u2"));
    await settle();
    expect(scrolled).toEqual([]);
    expect(observers.every((o) => o.disconnected)).toBe(true);
  });

  it("a result clicked while the viewer is still loading cancels the viewer", async () => {
    const container = editorRoot(fileBlock("b1", "spec.pdf", "/api/uploads/u1"));
    render(<FilePreviewLayer container={container} pendingFor="n1" />);
    act(() => {
      setPendingFileTarget(target());
      setPendingFileTarget(null);
    });
    await settle();
    expect(scrolled).toEqual(["b1"]);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("phone: reopening the search layer while the job waits drops the target", async () => {
    stubLayoutTier("phone");
    const browse = (searchOpen: boolean): PhoneBrowseState => ({ openSearch: () => {}, searchOpen, createNote: async () => {} });
    const layer = (searchOpen: boolean, container: HTMLElement) => (
      <PhoneBrowseContext.Provider value={browse(searchOpen)}>
        <FilePreviewLayer container={container} pendingFor="n1" />
      </PhoneBrowseContext.Provider>
    );
    const container = editorRoot();
    const { rerender } = render(layer(true, container));
    act(() => setPendingFileTarget(target({ kind: "section" })));
    rerender(layer(false, container));
    expect(takePendingFileTarget("n1", "upload")).toBeNull();
    rerender(layer(true, container));
    rerender(layer(false, container));
    container.append(fileBlock("b1", "notes.txt", "/api/uploads/u1"));
    await settle();
    expect(scrolled).toEqual([]);
    expect(flash("b1")).toBeNull();
  });

  it("a block id that is not a valid anchor is left alone without an error", async () => {
    const container = editorRoot(fileBlock('b"1', "notes.txt", "/api/uploads/u1"));
    setPendingFileTarget(target({ kind: "section" }));
    expect(() => render(<FilePreviewLayer container={container} pendingFor="n1" />)).not.toThrow();
    await settle();
    expect(scrolled).toEqual([]);
  });

  it("unmounting while waiting cancels the job", async () => {
    const container = editorRoot();
    setPendingFileTarget(target());
    const { unmount } = render(<FilePreviewLayer container={container} pendingFor="n1" />);
    expect(observers.length).toBeGreaterThan(0);
    unmount();
    container.append(fileBlock("b1", "spec.pdf", "/api/uploads/u1"));
    await settle();
    expect(scrolled).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(observers.every((o) => o.disconnected)).toBe(true);
  });
});

describe("which layer takes a target", () => {
  it("the editor layer leaves a library file target for the references layer", async () => {
    const container = editorRoot(fileBlock("b1", "spec.pdf", "/api/uploads/u1"));
    setPendingFileTarget(target({ file: { item: "i1" } }));
    render(<FilePreviewLayer container={container} pendingFor="n1" />);
    await settle();
    expect(scrolled).toEqual([]);
    expect(takePendingFileTarget("n1", "item")).toMatchObject({ file: { item: "i1" } });
  });

  it("a references layer leaves an attachment target for the editor layer", async () => {
    const container = editorRoot(fileBlock("b1", "spec.pdf", "/api/uploads/u1"));
    setPendingFileTarget(target());
    render(<FilePreviewLayer container={container} pendingFor="n1" pendingWhich="item" />);
    await settle();
    expect(scrolled).toEqual([]);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(takePendingFileTarget("n1", "upload")).toMatchObject({ file: { upload: "u1" } });
  });

  it("onPendingTake runs only when this layer takes a target", async () => {
    const container = editorRoot();
    const taken = vi.fn();
    setPendingFileTarget(target());
    render(<FilePreviewLayer container={container} pendingFor="n1" pendingWhich="item" onPendingTake={taken} />);
    await settle();
    expect(taken).not.toHaveBeenCalled();
    act(() => setPendingFileTarget(target({ file: { item: "i1" } })));
    expect(taken).toHaveBeenCalledTimes(1);
  });

  it("onPendingTake runs once for a target taken when the layer mounts", async () => {
    const taken = vi.fn();
    setPendingFileTarget(target({ file: { item: "i1" } }));
    render(<FilePreviewLayer container={editorRoot()} pendingFor="n1" pendingWhich="item" onPendingTake={taken} />);
    await settle();
    expect(taken).toHaveBeenCalledTimes(1);
    expect(takePendingFileTarget("n1", "item")).toBeNull();
  });

  it("a new onPendingTake function neither takes again nor cancels the running scroll, and the next target calls it", async () => {
    const container = editorRoot(fileBlock("b1", "notes.txt", "/api/uploads/u1"));
    const first = vi.fn();
    const second = vi.fn();
    setPendingFileTarget(target({ kind: "section" }));
    const { rerender } = render(<FilePreviewLayer container={container} pendingFor="n1" onPendingTake={first} />);
    expect(scrolled).toEqual(["b1"]);
    expect(flash("b1")).not.toBeNull();
    rerender(<FilePreviewLayer container={container} pendingFor="n1" onPendingTake={second} />);
    await settle();
    expect(scrolled).toEqual(["b1"]);
    expect(flash("b1")).not.toBeNull();
    expect(first).toHaveBeenCalledTimes(1);
    expect(second).not.toHaveBeenCalled();
    act(() => setPendingFileTarget(target({ kind: "section", number: 2 })));
    expect(second).toHaveBeenCalledTimes(1);
  });
});
