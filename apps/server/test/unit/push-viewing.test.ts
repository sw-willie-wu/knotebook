import { describe, expect, it } from "vitest";
import { createViewingRegistry } from "../../src/push/viewing.js";

function setup() {
  let t = 1_000;
  const registry = createViewingRegistry({ ttlMs: 30_000, now: () => t });
  return { registry, advance: (ms: number) => (t += ms) };
}

describe("viewing registry", () => {
  it("counts an endpoint as viewed when any socket of the owner is viewing it", () => {
    const { registry } = setup();
    const a = {};
    const b = {};
    registry.report(a, { userId: "u1", endpoint: "e1", viewing: true });
    registry.report(b, { userId: "u1", endpoint: "e1", viewing: false });
    expect(registry.isViewing("e1", "u1")).toBe(true);
    registry.drop(a);
    expect(registry.isViewing("e1", "u1")).toBe(false);
  });

  it("ignores reports of another user on the same endpoint", () => {
    const { registry } = setup();
    registry.report({}, { userId: "u2", endpoint: "e1", viewing: true });
    expect(registry.isViewing("e1", "u1")).toBe(false);
  });

  it("expires a report that is not repeated within the ttl", () => {
    const { registry, advance } = setup();
    const a = {};
    registry.report(a, { userId: "u1", endpoint: "e1", viewing: true });
    advance(30_001);
    expect(registry.isViewing("e1", "u1")).toBe(false);
    registry.report(a, { userId: "u1", endpoint: "e1", viewing: true });
    expect(registry.isViewing("e1", "u1")).toBe(true);
  });

  it("forgets the old endpoint when a socket reports another one, or null", () => {
    const { registry } = setup();
    const a = {};
    registry.report(a, { userId: "u1", endpoint: "e1", viewing: true });
    registry.report(a, { userId: "u1", endpoint: "e2", viewing: true });
    expect(registry.isViewing("e1", "u1")).toBe(false);
    expect(registry.isViewing("e2", "u1")).toBe(true);
    registry.report(a, { userId: "u1", endpoint: null, viewing: false });
    expect(registry.isViewing("e2", "u1")).toBe(false);
  });
});
