import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { ChatLazyBoundary } from "./ChatLazyBoundary";

function Crash(): never {
  throw new Error("render failed");
}

function ChunkLoadFailure(): never {
  throw new TypeError("Failed to fetch dynamically imported module: /assets/ChatLazy-x.js");
}

describe("ChatLazyBoundary", () => {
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

  it("renders its children", () => {
    render(
      <ChatLazyBoundary resetKey="n1">
        <p>panel body</p>
      </ChatLazyBoundary>,
    );
    expect(screen.getByText("panel body")).toBeInTheDocument();
  });

  it("a child that throws shows the general error inline, in the given frame", async () => {
    render(
      <ChatLazyBoundary resetKey="n1" errorClassName="error-frame">
        <Crash />
      </ChatLazyBoundary>,
    );
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(i18n.t("errors.fallback"));
    expect(alert.parentElement).toHaveClass("error-frame");
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
  });

  it("a new resetKey in the error state reloads the page to try again", async () => {
    const { rerender } = render(
      <ChatLazyBoundary resetKey="n1">
        <Crash />
      </ChatLazyBoundary>,
    );
    await screen.findByRole("alert");
    rerender(
      <ChatLazyBoundary resetKey="n2">
        <Crash />
      </ChatLazyBoundary>,
    );
    expect(reload).toHaveBeenCalledTimes(1);
  });

  it("the same resetKey stays in the error state", async () => {
    const { rerender } = render(
      <ChatLazyBoundary resetKey="n1">
        <Crash />
      </ChatLazyBoundary>,
    );
    await screen.findByRole("alert");
    rerender(
      <ChatLazyBoundary resetKey="n1">
        <Crash />
      </ChatLazyBoundary>,
    );
    expect(reload).not.toHaveBeenCalled();
    expect(screen.getByRole("alert")).toBeInTheDocument();
  });

  it("a failed chunk load spends the chat reload allowance, not the note page's", () => {
    render(
      <ChatLazyBoundary resetKey="n1">
        <ChunkLoadFailure />
      </ChatLazyBoundary>,
    );
    expect(reload).toHaveBeenCalledTimes(1);
    expect(Object.keys(sessionStorage).filter((key) => key.startsWith("knotebook:chunk-reload:"))).toEqual(["knotebook:chunk-reload:chat"]);
  });
});
