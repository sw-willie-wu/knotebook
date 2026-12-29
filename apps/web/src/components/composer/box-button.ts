// Spaced by what is drawn, not by equal boxes: the buttons touch each other, and each places its icon with its own padding. The
// circle (`before`) is centred on the icon, not on the button; the icon is `relative` so it paints over the circle.
const BOX_BUTTON =
  "relative h-9 w-10 shrink-0 text-muted-foreground outline-none disabled:pointer-events-none disabled:opacity-50 [&>svg]:relative " +
  "before:absolute before:top-1 before:size-7 before:rounded-full before:transition-colors hover:before:bg-accent " +
  "focus-visible:before:bg-accent focus-visible:before:ring-2 focus-visible:before:ring-ring " +
  "after:absolute after:inset-x-0 after:-inset-y-1";

/** The "+": a 20px icon. */
export const BOX_ADD_BUTTON = `${BOX_BUTTON} -ml-1 pl-3 pr-2 before:left-2`;

/** A button of `Composer`'s `tools`: a 16px icon. The last one stands beside Send's circle and needs more room on its right. */
export const BOX_TOOL_BUTTON = `${BOX_BUTTON} pl-[17px] pr-[7px] before:left-[11px] last:pl-2 last:pr-4 last:before:left-0.5`;
