import { act, render, screen } from "@testing-library/react";
import { Suspense, createElement } from "react";
import { describe, expect, it, vi } from "vitest";

vi.mock("./PresentationOverlay", () => ({ default: () => createElement("div", { "data-testid": "overlay" }) }));

describe("LazyPresentation (#233)", () => {
  it("renders the overlay on the first render, with no Suspense fallback, once preloaded", async () => {
    const { LazyPresentation, preloadPresentation } = await import("./lazy");
    preloadPresentation();
    await act(async () => {
      await Promise.resolve();
    });
    render(
      createElement(Suspense, { fallback: createElement("div", { "data-testid": "fallback" }) }, createElement(LazyPresentation, { variant: "member", doc: {} as never, title: "t" })),
    );
    expect(screen.queryByTestId("fallback")).toBeNull();
    expect(screen.getByTestId("overlay")).toBeTruthy();
  });
});
