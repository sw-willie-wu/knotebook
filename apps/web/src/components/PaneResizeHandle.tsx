import { useEffect, useRef, useState } from "react";
import { cn } from "@/lib/utils";

/** `edge`: the side of the resized pane the handle sits on. A horizontal handle is a line across that resizes heights. */
type HandleAxis = { orientation?: "vertical"; edge: "left" | "right" } | { orientation: "horizontal"; edge: "top" | "bottom" };

/** `placementClassName` must be a full literal (Tailwind scans statically). `onChange(px, true)` only on commit (release, keyboard, double-click). The outward arrow key widens (right edge: ArrowRight; left edge: ArrowLeft; bottom edge: ArrowDown; top edge: ArrowUp); Home/End go to min/max. */
export function PaneResizeHandle({
  width,
  onChange,
  min,
  max,
  defaultWidth,
  step,
  edge,
  orientation = "vertical",
  label,
  valueText,
  placementClassName,
}: {
  /** The pane's size along the handle's axis: its height for a horizontal handle. */
  width: number;
  onChange: (px: number, commit: boolean) => void;
  min: number;
  max: number;
  defaultWidth: number;
  step: number;
  label: string;
  valueText?: string;
  placementClassName: string;
} & HandleAxis) {
  // Persist from `latest`, not the render-closure `width`: pointermove state may not be committed before pointerup in a real browser (jsdom cannot show this).
  const dragRef = useRef<{ start: number; startWidth: number; latest: number } | null>(null);
  const [dragging, setDragging] = useState(false);
  const horizontal = orientation === "horizontal";
  const sign = edge === "right" || edge === "bottom" ? 1 : -1;
  const clamp = (px: number) => Math.min(max, Math.max(min, Math.round(px)));

  useEffect(() => {
    if (!dragging) return;
    const { style } = document.body;
    const previous = { cursor: style.cursor, userSelect: style.userSelect };
    style.cursor = horizontal ? "row-resize" : "col-resize";
    style.userSelect = "none";
    return () => {
      style.cursor = previous.cursor;
      style.userSelect = previous.userSelect;
    };
  }, [dragging, horizontal]);

  function endDrag(): void {
    const drag = dragRef.current;
    if (!drag) return; // a lostpointercapture still arrives after pointerup
    dragRef.current = null;
    setDragging(false);
    onChange(drag.latest, true);
  }

  return (
    <div
      role="separator"
      aria-orientation={orientation}
      aria-label={label}
      aria-valuenow={width}
      aria-valuemin={min}
      aria-valuemax={max}
      aria-valuetext={valueText}
      tabIndex={0}
      data-dragging={dragging ? "" : undefined}
      className={cn(
        horizontal
          ? "group/resize absolute inset-x-0 flex h-3 cursor-row-resize touch-none select-none items-center outline-none"
          : "group/resize absolute inset-y-0 flex w-3 cursor-col-resize touch-none select-none justify-center outline-none",
        placementClassName,
      )}
      // Not preventDefault on pointerdown: it would suppress the compatibility mouse events, which the double-click reset may rely on.
      onPointerDown={(event) => {
        if (event.button !== 0) return;
        event.currentTarget.setPointerCapture(event.pointerId);
        dragRef.current = { start: horizontal ? event.clientY : event.clientX, startWidth: width, latest: width };
        setDragging(true);
      }}
      onPointerMove={(event) => {
        const drag = dragRef.current;
        if (!drag) return;
        drag.latest = clamp(drag.startWidth + sign * ((horizontal ? event.clientY : event.clientX) - drag.start));
        onChange(drag.latest, false);
      }}
      onPointerUp={endDrag}
      onPointerCancel={endDrag}
      onLostPointerCapture={endDrag}
      onDoubleClick={() => onChange(defaultWidth, true)}
      onKeyDown={(event) => {
        const keys: Partial<Record<string, number>> = horizontal
          ? { ArrowUp: width - sign * step, ArrowDown: width + sign * step, Home: min, End: max }
          : { ArrowLeft: width - sign * step, ArrowRight: width + sign * step, Home: min, End: max };
        const next = keys[event.key];
        if (next === undefined) return;
        event.preventDefault();
        onChange(clamp(next), true);
      }}
    >
      {/* classes must be full literals (Tailwind static scan). Hover changes only the cursor (no line); the ring line shows only while dragging or keyboard-focused. */}
      <div
        aria-hidden="true"
        className={
          horizontal
            ? "h-0.5 w-full rounded-full transition-colors group-focus-visible/resize:bg-ring group-data-[dragging]/resize:bg-ring"
            : "h-full w-0.5 rounded-full transition-colors group-focus-visible/resize:bg-ring group-data-[dragging]/resize:bg-ring"
        }
      />
    </div>
  );
}
