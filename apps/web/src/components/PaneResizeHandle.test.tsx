import { describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState, type ComponentProps } from "react";
import { PaneResizeHandle } from "./PaneResizeHandle";

type Props = ComponentProps<typeof PaneResizeHandle>;

function Harness({ onChange, ...props }: Omit<Props, "width" | "onChange"> & { onChange: Props["onChange"] }) {
  const [width, setWidth] = useState(300);
  return (
    <PaneResizeHandle
      {...(props as Props)}
      width={width}
      onChange={(px, commit) => {
        setWidth(px);
        onChange(px, commit);
      }}
    />
  );
}

const common = { min: 200, max: 400, defaultWidth: 320, step: 16, label: "Resize", placementClassName: "left-0" };

describe("PaneResizeHandle", () => {
  it("without an orientation it is the vertical handle it always was: clientX, ArrowLeft/ArrowRight, col-resize", () => {
    const onChange = vi.fn();
    render(<Harness {...common} edge="right" onChange={onChange} />);
    const handle = screen.getByRole("separator", { name: "Resize" });
    expect(handle).toHaveAttribute("aria-orientation", "vertical");
    expect(handle).toHaveClass("inset-y-0", "w-3", "cursor-col-resize");
    expect(handle).not.toHaveAttribute("aria-valuetext");

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    expect(document.body.style.cursor).toBe("col-resize");
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 140, clientY: 500 });
    expect(onChange).toHaveBeenLastCalledWith(340, false);
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(onChange).toHaveBeenLastCalledWith(340, true);
    expect(document.body.style.cursor).toBe("");

    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(onChange).toHaveBeenLastCalledWith(356, true);
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    expect(onChange).toHaveBeenLastCalledWith(340, true);
    onChange.mockClear();
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(onChange).not.toHaveBeenCalled();
  });

  it("horizontal: aria-orientation horizontal, clientY drives it, ArrowDown/ArrowUp step it (bottom edge: down grows), ArrowLeft/ArrowRight do nothing", () => {
    const onChange = vi.fn();
    render(<Harness {...common} orientation="horizontal" edge="bottom" valueText="50%" onChange={onChange} />);
    const handle = screen.getByRole("separator", { name: "Resize" });
    expect(handle).toHaveAttribute("aria-orientation", "horizontal");
    expect(handle).toHaveAttribute("aria-valuenow", "300");
    expect(handle).toHaveAttribute("aria-valuemin", "200");
    expect(handle).toHaveAttribute("aria-valuemax", "400");
    expect(handle).toHaveAttribute("aria-valuetext", "50%");
    expect(handle).toHaveClass("inset-x-0", "h-3", "cursor-row-resize");

    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 100, clientY: 100 });
    expect(document.body.style.cursor).toBe("row-resize");
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 900, clientY: 130 });
    expect(onChange).toHaveBeenLastCalledWith(330, false);
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 900, clientY: 900 });
    expect(onChange).toHaveBeenLastCalledWith(400, false);
    fireEvent.pointerUp(handle, { pointerId: 1 });
    expect(onChange).toHaveBeenLastCalledWith(400, true);

    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(onChange).toHaveBeenLastCalledWith(384, true);
    fireEvent.keyDown(handle, { key: "ArrowDown" });
    expect(onChange).toHaveBeenLastCalledWith(400, true);
    onChange.mockClear();
    fireEvent.keyDown(handle, { key: "ArrowLeft" });
    fireEvent.keyDown(handle, { key: "ArrowRight" });
    expect(onChange).not.toHaveBeenCalled();

    fireEvent.keyDown(handle, { key: "Home" });
    expect(onChange).toHaveBeenLastCalledWith(200, true);
    fireEvent.doubleClick(handle);
    expect(onChange).toHaveBeenLastCalledWith(320, true);
  });

  it("a top-edge horizontal handle grows its pane upwards", () => {
    const onChange = vi.fn();
    render(<Harness {...common} orientation="horizontal" edge="top" onChange={onChange} />);
    const handle = screen.getByRole("separator", { name: "Resize" });
    fireEvent.keyDown(handle, { key: "ArrowUp" });
    expect(onChange).toHaveBeenLastCalledWith(316, true);
    fireEvent.pointerDown(handle, { button: 0, pointerId: 1, clientX: 0, clientY: 100 });
    fireEvent.pointerMove(handle, { pointerId: 1, clientX: 0, clientY: 80 });
    expect(onChange).toHaveBeenLastCalledWith(336, false);
  });
});
