import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { ResultButtons } from "./ResultButtons";

const handlers = () => ({ onApply: vi.fn(), onDiscard: vi.fn(), onRegenerate: vi.fn() });
const names = () => screen.getAllByRole("button").map((button) => button.getAttribute("aria-label"));

describe("ResultButtons", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  it.each([
    ["en", ["Apply", "Cancel", "Regenerate"]],
    ["zh-TW", ["套用", "取消", "重新產生"]],
  ])("three icon-only buttons in order, each with a name and the same tooltip (%s)", async (language, expected) => {
    await i18n.changeLanguage(language);
    render(<ResultButtons {...handlers()} />);
    expect(names()).toEqual(expected);
    for (const button of screen.getAllByRole("button")) {
      expect(button).toHaveAttribute("title", button.getAttribute("aria-label"));
      expect(button).toHaveAttribute("type", "button");
      expect(button.textContent).toBe("");
      expect(button.querySelector("svg")).toHaveAttribute("aria-hidden", "true");
    }
  });

  it("each button calls its own handler", () => {
    const props = handlers();
    render(<ResultButtons {...props} />);
    for (const [name, handler] of [
      ["Apply", props.onApply],
      ["Cancel", props.onDiscard],
      ["Regenerate", props.onRegenerate],
    ] as const) {
      fireEvent.click(screen.getByRole("button", { name }));
      expect(handler).toHaveBeenCalledTimes(1);
    }
  });

  it("applyDisabled disables Apply only; busy disables all three", () => {
    const { rerender } = render(<ResultButtons {...handlers()} applyDisabled />);
    expect(screen.getByRole("button", { name: "Apply" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeEnabled();
    expect(screen.getByRole("button", { name: "Regenerate" })).toBeEnabled();
    rerender(<ResultButtons {...handlers()} busy />);
    for (const button of screen.getAllByRole("button")) expect(button).toBeDisabled();
  });

  it("an action without a handler has no button, and extra follows the buttons", () => {
    render(<ResultButtons onDiscard={() => {}} extra={<button type="button" aria-label="More" />} />);
    expect(names()).toEqual(["Cancel", "More"]);
  });

  it("phone buttons are 44 by 40 and further apart than desktop ones", () => {
    const { container, rerender } = render(<ResultButtons {...handlers()} />);
    expect(container.firstElementChild).toHaveClass("gap-1.5");
    expect(screen.getByRole("button", { name: "Apply" })).toHaveClass("h-7", "w-7");
    rerender(<ResultButtons {...handlers()} size="phone" />);
    expect(container.firstElementChild).toHaveClass("gap-2");
    expect(screen.getByRole("button", { name: "Apply" })).toHaveClass("h-10", "w-11");
  });
});
