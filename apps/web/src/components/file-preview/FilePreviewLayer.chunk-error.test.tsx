import { afterEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen } from "@testing-library/react";

vi.mock("./FilePreviewDialog", () => {
  throw new Error("chunk failed to load");
});

const { FilePreviewLayer } = await import("./FilePreviewLayer");
const { loadFilePreview } = await import("./file-preview-chunk");
const { setPendingFileTarget } = await import("./pending-target");
const originalScrollIntoView = Element.prototype.scrollIntoView;

afterEach(() => {
  setPendingFileTarget(null);
  cleanup();
  document.body.innerHTML = "";
  Element.prototype.scrollIntoView = originalScrollIntoView;
  vi.restoreAllMocks();
});

describe("the preview chunk fails to load", () => {
  it("the file opens in a new tab as it did before, and no modal or error appears on the page", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const container = document.createElement("div");
    container.innerHTML =
      '<div class="bn-block-content" data-content-type="file"><div class="bn-file-name"><a href="/api/uploads/u1" target="_blank" rel="noopener">data.csv</a></div></div>';
    document.body.append(container);
    render(<FilePreviewLayer container={container} />);
    fireEvent.click(container.querySelector("a")!, { button: 0 });
    await vi.waitFor(() => expect(open).toHaveBeenCalledWith("/api/uploads/u1", "_blank", "noopener"));
    await act(async () => {});
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(container.textContent).toBe("data.csv");
  });

  it("a pending PDF target whose chunk fails to load opens nothing", async () => {
    const open = vi.spyOn(window, "open").mockReturnValue(null);
    const scrollIntoView = vi.fn();
    Element.prototype.scrollIntoView = scrollIntoView;
    const container = document.createElement("div");
    container.innerHTML =
      '<div class="bn-block-outer" data-id="b1"><div class="bn-block"><div class="bn-block-content" data-content-type="file"><div class="bn-file-name"><a href="/api/uploads/u1" target="_blank" rel="noopener">spec.pdf</a></div></div></div></div>';
    document.body.append(container);
    setPendingFileTarget({ noteId: "n1", file: { upload: "u1" }, kind: "page", number: 2 });
    render(<FilePreviewLayer container={container} pendingFor="n1" />);
    expect(scrollIntoView).toHaveBeenCalledTimes(1);
    expect(document.querySelector('[data-anchor-flash="b1"]')).not.toBeNull();
    // Same in-flight import as the layer's, so its failure handler has run once this settles.
    await expect(loadFilePreview()).rejects.toThrow();
    await act(async () => {});
    expect(open).not.toHaveBeenCalled();
    expect(screen.queryByRole("dialog")).toBeNull();
  });
});
