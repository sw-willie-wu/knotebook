import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";

const copyTextMock = vi.hoisted(() => vi.fn<(text: string) => Promise<boolean>>());
vi.mock("@/lib/clipboard", () => ({ copyText: copyTextMock }));
const toastMock = vi.hoisted(() => vi.fn());
vi.mock("@/components/ui/toast", async (importOriginal) => ({ ...(await importOriginal<object>()), toast: toastMock }));

const i18n = (await import("@/i18n")).default;
const { BlockCopyButton } = await import("./BlockCopyButton");
const { COPIED_FEEDBACK_MS, BLOCK_COPY_ATTR } = await import("./copy-source");

beforeEach(async () => {
  await i18n.changeLanguage("en");
  copyTextMock.mockReset();
  copyTextMock.mockResolvedValue(true);
  toastMock.mockReset();
});
afterEach(() => vi.useRealTimers());

describe("BlockCopyButton (#634)", () => {
  it("is a real button labelled Copy, carrying block-control and no text node", () => {
    render(<BlockCopyButton text="x" />);
    const button = screen.getByRole("button", { name: "Copy" });
    expect(button).toHaveAttribute("type", "button");
    expect(button).toHaveAttribute(BLOCK_COPY_ATTR);
    expect(button.className.split(/\s+/)).toContain("block-control");
    expect(button.textContent).toBe("");
  });

  it("copies exactly the text it was given, shows Copied, then reverts", async () => {
    vi.useFakeTimers();
    render(<BlockCopyButton text={"\\frac{a}{b}"} />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    });
    expect(copyTextMock).toHaveBeenCalledWith("\\frac{a}{b}");
    expect(screen.getByRole("button", { name: "Copied" })).toHaveAttribute("title", "Copied");

    await act(async () => {
      await vi.advanceTimersByTimeAsync(COPIED_FEEDBACK_MS - 1);
    });
    expect(screen.getByRole("button", { name: "Copied" })).toBeInTheDocument();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1);
    });
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
  });

  it("a failed copy shows a destructive toast and stays on Copy", async () => {
    copyTextMock.mockResolvedValue(false);
    render(<BlockCopyButton text="x" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "Copy" }));
    });
    expect(toastMock).toHaveBeenCalledWith({ title: "Couldn't copy to the clipboard.", variant: "destructive" });
    expect(screen.getByRole("button", { name: "Copy" })).toBeInTheDocument();
  });

  it("mousedown is prevented, so pressing it doesn't take focus from the editor", () => {
    render(<BlockCopyButton text="x" />);
    const down = new MouseEvent("mousedown", { bubbles: true, cancelable: true });
    screen.getByRole("button", { name: "Copy" }).dispatchEvent(down);
    expect(down.defaultPrevented).toBe(true);
  });

  it("zh-TW labels", async () => {
    await i18n.changeLanguage("zh-TW");
    render(<BlockCopyButton text="x" />);
    await act(async () => {
      fireEvent.click(screen.getByRole("button", { name: "複製" }));
    });
    expect(screen.getByRole("button", { name: "已複製" })).toBeInTheDocument();
  });
});
