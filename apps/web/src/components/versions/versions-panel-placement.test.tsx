import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, renderHook, screen } from "@testing-library/react";
import { useRef, useState, type ReactNode } from "react";
import { stubLayoutTier, type LayoutTier } from "@/test/layout-tier";
import { PanelPlacementContext, type PanelPlacementMode } from "@/lib/panel-placement";
import { useChatReferencesDismiss } from "@/components/chat/use-chat-references-dismiss";
import {
  VERSIONS_PANEL_PLACEMENT,
  VERSIONS_PANEL_PLACEMENT_DOCKED,
  useSharedPanelWidth,
  useVersionsPanelPlacement,
} from "./versions-panel-width";

const inMode = (mode: PanelPlacementMode) => ({ children }: { children: ReactNode }) => (
  <PanelPlacementContext.Provider value={mode}>{children}</PanelPlacementContext.Provider>
);

afterEach(() => vi.unstubAllGlobals());

describe("panel placement classes", () => {
  it("the docked literal is the one the panels use from 1280, without absolute positioning or a shadow", () => {
    expect(VERSIONS_PANEL_PLACEMENT_DOCKED).toBe("relative z-30 w-[var(--versions-panel-width)]");
    expect(VERSIONS_PANEL_PLACEMENT_DOCKED).not.toMatch(/absolute|shadow|max-xl|xl:/);
  });

  it.each(["phone", "compact", "overlay", "docked"] as LayoutTier[])("%s: auto gives the floating literal, docked the docked literal", (tier) => {
    stubLayoutTier(tier);
    expect(renderHook(() => useVersionsPanelPlacement()).result.current).toBe(VERSIONS_PANEL_PLACEMENT);
    expect(renderHook(() => useVersionsPanelPlacement(), { wrapper: inMode("auto") }).result.current).toBe(VERSIONS_PANEL_PLACEMENT);
    expect(renderHook(() => useVersionsPanelPlacement(), { wrapper: inMode("docked") }).result.current).toBe(VERSIONS_PANEL_PLACEMENT_DOCKED);
  });
});

describe("shared panel width under the placement mode", () => {
  function Probe({ onChange }: { onChange: (px: number, commit: boolean) => void }) {
    const { asideRef, shownWidth, handleWidthChange } = useSharedPanelWidth(320, onChange);
    return (
      <aside ref={asideRef}>
        <span data-testid="shown">{shownWidth}</span>
        <button type="button" onClick={() => handleWidthChange(250, true)}>drag</button>
      </aside>
    );
  }

  function stubRenderedWidth(px: number) {
    vi.stubGlobal(
      "ResizeObserver",
      class {
        constructor(private readonly cb: () => void) {}
        observe() {
          this.cb();
        }
        unobserve() {}
        disconnect() {}
      },
    );
    vi.spyOn(HTMLElement.prototype, "getBoundingClientRect").mockReturnValue({ width: px } as DOMRect);
  }

  it("auto, floating tier, panel clamped to 200: the handle reports 200 and a drag below the setting writes nothing", () => {
    stubLayoutTier("overlay");
    stubRenderedWidth(200);
    const onChange = vi.fn();
    render(<Probe onChange={onChange} />, { wrapper: inMode("auto") });
    expect(screen.getByTestId("shown")).toHaveTextContent("200");
    fireEvent.click(screen.getByText("drag"));
    expect(onChange).not.toHaveBeenCalled();
  });

  it("docked at the same tier and rendered width: the setting is the shown width and the drag is written", () => {
    stubLayoutTier("overlay");
    stubRenderedWidth(200);
    const onChange = vi.fn();
    render(<Probe onChange={onChange} />, { wrapper: inMode("docked") });
    expect(screen.getByTestId("shown")).toHaveTextContent("320");
    fireEvent.click(screen.getByText("drag"));
    expect(onChange).toHaveBeenCalledWith(250, true);
  });
});

describe("chat references dismiss under the placement mode", () => {
  function Row() {
    const [open, setOpen] = useState(true);
    const toggleRef = useRef<HTMLButtonElement>(null);
    const { onKeyDown } = useChatReferencesDismiss({ panelOpen: open, close: () => setOpen(false) }, toggleRef);
    return (
      <div onKeyDown={onKeyDown}>
        <span data-testid="state">{open ? "open" : "closed"}</span>
        <div data-references-panel-slot="">
          <input aria-label="field" />
        </div>
      </div>
    );
  }

  it("auto at 900 px: Esc inside the references panel closes it; docked: it does not", () => {
    stubLayoutTier("overlay");
    const auto = render(<Row />, { wrapper: inMode("auto") });
    fireEvent.keyDown(screen.getByLabelText("field"), { key: "Escape" });
    expect(screen.getByTestId("state")).toHaveTextContent("closed");
    auto.unmount();
    render(<Row />, { wrapper: inMode("docked") });
    fireEvent.keyDown(screen.getByLabelText("field"), { key: "Escape" });
    expect(screen.getByTestId("state")).toHaveTextContent("open");
  });
});
