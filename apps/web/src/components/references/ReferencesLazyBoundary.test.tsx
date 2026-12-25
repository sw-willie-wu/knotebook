import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { ReferencesLazyBoundary } from "./ReferencesLazyBoundary";

function Crash(): never {
  throw new Error("render failed");
}

describe("ReferencesLazyBoundary", () => {
  let reload: ReturnType<typeof vi.fn>;

  beforeEach(async () => {
    await i18n.changeLanguage("en");
    sessionStorage.clear();
    reload = vi.fn();
    vi.stubGlobal("location", { ...window.location, reload });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });

  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    sessionStorage.clear();
  });

  it("without a resetKey, a new note id leaves the error state", async () => {
    const { rerender } = render(
      <ReferencesLazyBoundary noteId="n1">
        <Crash />
      </ReferencesLazyBoundary>,
    );
    expect(await screen.findByRole("alert")).toHaveTextContent(i18n.t("errors.fallback"));
    rerender(
      <ReferencesLazyBoundary noteId="n2">
        <Crash />
      </ReferencesLazyBoundary>,
    );
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("with a resetKey, a new resetKey leaves the error state", async () => {
    const { rerender } = render(
      <ReferencesLazyBoundary noteId={null} resetKey="c1">
        <Crash />
      </ReferencesLazyBoundary>,
    );
    await screen.findByRole("alert");
    rerender(
      <ReferencesLazyBoundary noteId={null} resetKey="c2">
        <Crash />
      </ReferencesLazyBoundary>,
    );
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("with a resetKey, the note id no longer decides: the same resetKey stays in the error state", async () => {
    const { rerender } = render(
      <ReferencesLazyBoundary noteId="n1" resetKey="c1">
        <Crash />
      </ReferencesLazyBoundary>,
    );
    await screen.findByRole("alert");
    rerender(
      <ReferencesLazyBoundary noteId="n2" resetKey="c1">
        <Crash />
      </ReferencesLazyBoundary>,
    );
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });
});
