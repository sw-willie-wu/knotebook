/** The docs state these figures (docs/known-limitations/uploads.md and the CHANGELOG), so changing a constant means changing the docs too. */
import { describe, expect, it } from "vitest";
import {
  ORPHAN_SWEEP_FIRST_DELAY_MS,
  ORPHAN_SWEEP_GRACE_MS,
  ORPHAN_SWEEP_INTERVAL_MS,
  ORPHAN_SWEEP_MAX_RATIO,
} from "../../src/uploads/orphan-sweep.js";

describe("orphan file sweep constants", () => {
  it("pins the schedule and the grace period stated in the docs", () => {
    expect(ORPHAN_SWEEP_FIRST_DELAY_MS).toBe(10 * 60 * 1000);
    expect(ORPHAN_SWEEP_INTERVAL_MS).toBe(6 * 60 * 60 * 1000);
    expect(ORPHAN_SWEEP_GRACE_MS).toBe(24 * 60 * 60 * 1000);
  });

  it("pins the safety guard: more than half", () => {
    expect(ORPHAN_SWEEP_MAX_RATIO).toBe(0.5);
  });
});
