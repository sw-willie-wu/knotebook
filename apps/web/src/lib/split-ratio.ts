import { SPLIT_DIVIDER, SPLIT_NOTE_MIN_HEIGHT, SPLIT_NOTE_MIN_WIDTH, type SplitLayout } from "./split-layout";

export type SplitOrientation = Exclude<SplitLayout, "first-only">;

/** The same minimums the layout rule uses, so a dragged note never ends up below what made the orientation fit. */
export const SPLIT_NOTE_MIN_SIZE: Record<SplitOrientation, number> = {
  row: SPLIT_NOTE_MIN_WIDTH,
  stacked: SPLIT_NOTE_MIN_HEIGHT,
};

export const SPLIT_RATIO_DEFAULT = 0.5;
export const SPLIT_RATIO_STORAGE_KEYS: Record<SplitOrientation, string> = {
  row: "split.ratio",
  stacked: "split.ratioStacked",
};

/** Share of the first note, rounded to 0.01. */
function normalize(ratio: number): number {
  return Math.round(ratio * 100) / 100;
}

/** Missing, malformed or out-of-range values give the default. */
export function readSplitRatio(orientation: SplitOrientation): number {
  try {
    const raw = window.localStorage.getItem(SPLIT_RATIO_STORAGE_KEYS[orientation]);
    if (raw === null || raw.trim() === "") return SPLIT_RATIO_DEFAULT;
    const value = Number(raw);
    if (!Number.isFinite(value) || value <= 0 || value >= 1) return SPLIT_RATIO_DEFAULT;
    return normalize(value);
  } catch {
    return SPLIT_RATIO_DEFAULT;
  }
}

/** The default removes the key; a non-finite or out-of-range value is not stored. */
export function writeSplitRatio(orientation: SplitOrientation, ratio: number): void {
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio >= 1) return;
  const value = normalize(ratio);
  try {
    if (value === SPLIT_RATIO_DEFAULT) window.localStorage.removeItem(SPLIT_RATIO_STORAGE_KEYS[orientation]);
    else window.localStorage.setItem(SPLIT_RATIO_STORAGE_KEYS[orientation], String(value));
  } catch {
    // Unwritable storage: the ratio lives only in this session's state.
  }
}

/**
 * Ratio actually used at render, so each note keeps at least its orientation's minimum along the axis. `axisSize` includes the
 * divider. The stored ratio is never rewritten by this clamp.
 */
export function clampSplitRatio(ratio: number, axisSize: number, orientation: SplitOrientation): number {
  const content = axisSize - SPLIT_DIVIDER;
  const min = SPLIT_NOTE_MIN_SIZE[orientation];
  if (!Number.isFinite(ratio) || !Number.isFinite(content) || content < 2 * min) return SPLIT_RATIO_DEFAULT;
  const low = min / content;
  return Math.min(1 - low, Math.max(low, ratio));
}
