import { createRef, useState, type RefObject } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { Composer, type ComposerProps } from "./Composer";

vi.mock("@/lib/layout-tiers", async (orig) => ({ ...(await orig<typeof import("@/lib/layout-tiers")>()), isTouch: vi.fn(() => false) }));
import { isTouch } from "@/lib/layout-tiers";

function setup(props: Partial<ComposerProps> = {}) {
  const inputRef = createRef<HTMLTextAreaElement>();
  const onSubmit = vi.fn();
  const onChange = vi.fn();
  const base: ComposerProps = { value: "hello", onChange, onSubmit, canSend: true, inputRef, ...props };
  const view = render(<Composer {...base} />);
  return { ...view, onSubmit, onChange, inputRef, rerender: (p: Partial<ComposerProps>) => view.rerender(<Composer {...base} {...p} />) };
}

const field = () => screen.getByRole("textbox", { name: i18n.t("composer.placeholder") });

afterEach(() => {
  vi.mocked(isTouch).mockReturnValue(false);
  vi.unstubAllGlobals();
});

describe("Composer keys", () => {
  it("Enter sends and is not inserted", () => {
    const { onSubmit } = setup();
    expect(fireEvent.keyDown(field(), { key: "Enter" })).toBe(false);
    expect(onSubmit).toHaveBeenCalledTimes(1);
  });
  it("Enter does nothing when canSend is false", () => {
    const { onSubmit } = setup({ canSend: false });
    fireEvent.keyDown(field(), { key: "Enter" });
    expect(onSubmit).not.toHaveBeenCalled();
  });
  it("Shift+Enter stays a new line", () => {
    const { onSubmit } = setup();
    expect(fireEvent.keyDown(field(), { key: "Enter", shiftKey: true })).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });
  it("Enter on a touch device stays a new line", () => {
    vi.mocked(isTouch).mockReturnValue(true);
    const { onSubmit } = setup();
    expect(fireEvent.keyDown(field(), { key: "Enter" })).toBe(true);
    expect(onSubmit).not.toHaveBeenCalled();
  });
  it("Enter while composing (isComposing, or Safari's keyCode 229) does not send", () => {
    const { onSubmit } = setup();
    fireEvent.keyDown(field(), { key: "Enter", isComposing: true });
    fireEvent.keyDown(field(), { key: "Enter", keyCode: 229 });
    expect(onSubmit).not.toHaveBeenCalled();
  });
  it("typing calls onChange with the new text", () => {
    const { onChange } = setup();
    fireEvent.change(field(), { target: { value: "hello!" } });
    expect(onChange).toHaveBeenCalledWith("hello!");
  });
});

describe("Composer buttons", () => {
  it("Send is named in both languages and submits", async () => {
    const { onSubmit } = setup();
    fireEvent.click(screen.getByRole("button", { name: i18n.t("composer.send") }));
    expect(onSubmit).toHaveBeenCalledTimes(1);
    await i18n.changeLanguage("zh-TW");
    expect(screen.getByRole("button", { name: "送出" })).toBeInTheDocument();
    expect(field()).toHaveAttribute("placeholder", "問一個問題…");
    await i18n.changeLanguage("en");
  });
  it("Send is disabled, and still drawn at full opacity, when canSend is false", () => {
    const { onSubmit } = setup({ canSend: false });
    const send = screen.getByRole("button", { name: i18n.t("composer.send") });
    expect(send).toBeDisabled();
    expect(send.className).toContain("disabled:opacity-100");
    fireEvent.submit(send.closest("form")!);
    expect(onSubmit).not.toHaveBeenCalled();
  });
  it("Send's pointerdown is prevented so the field keeps focus", () => {
    setup();
    const send = screen.getByRole("button", { name: i18n.t("composer.send") });
    expect(fireEvent.pointerDown(send)).toBe(false);
  });
  it("Stop replaces Send, as a different element, and calls onStop", () => {
    const onStop = vi.fn();
    const stopRef: RefObject<HTMLButtonElement | null> = createRef();
    const running = { onStop, stopRef, label: "Stop" };
    const { rerender } = setup();
    const send = screen.getByRole("button", { name: "Send" });
    rerender({ running });
    expect(screen.queryByRole("button", { name: "Send" })).toBeNull();
    const stop = screen.getByRole("button", { name: "Stop" });
    expect(stop).not.toBe(send);
    expect(stopRef.current).toBe(stop);
    expect(stop).toHaveAttribute("type", "button");
    fireEvent.click(stop);
    expect(onStop).toHaveBeenCalledTimes(1);
    rerender({ running: null });
    expect(screen.getByRole("button", { name: "Send" })).not.toBe(send);
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });
});

describe("Composer lines under the box", () => {
  it("over-limit line, aria-invalid and aria-describedby", () => {
    setup({ overBy: 3 });
    const line = screen.getByText(i18n.t("composer.over", { count: 3 }));
    expect(line).toHaveTextContent("3 characters over the limit");
    expect(field()).toHaveAttribute("aria-invalid", "true");
    expect(field().getAttribute("aria-describedby")!.split(" ")).toContain(line.id);
  });
  it("singular wording for one character", () => {
    setup({ overBy: 1 });
    expect(screen.getByText("1 character over the limit")).toBeInTheDocument();
  });
  it("no over line, and not invalid, when within the limit", () => {
    setup({ overBy: null });
    expect(screen.queryByText(/over the limit/)).toBeNull();
    expect(field()).not.toHaveAttribute("aria-invalid");
    expect(field()).not.toHaveAttribute("aria-describedby");
  });
  it("hint is a status line, error an alert, both described, with the caller's ids kept", () => {
    setup({ hint: "Starting…", error: "Failed", describedBy: "extra" });
    const hint = screen.getByRole("status");
    const alert = screen.getByRole("alert");
    expect(hint).toHaveTextContent("Starting…");
    expect(alert).toHaveTextContent("Failed");
    const ids = field().getAttribute("aria-describedby")!.split(" ");
    expect(ids).toEqual(expect.arrayContaining([hint.id, alert.id, "extra"]));
  });
  it("lines sit outside the rounded box", () => {
    setup({ hint: "Starting…", overBy: 2 });
    const form = field().closest("form")!;
    expect(form.contains(screen.getByRole("status"))).toBe(false);
    expect(form.contains(screen.getByText(/over the limit/))).toBe(false);
  });
});

describe("Composer shell", () => {
  it("disabled and read-only reach the field", () => {
    const { rerender } = setup({ disabled: true });
    expect(field()).toBeDisabled();
    rerender({ disabled: false, readOnly: true });
    expect(field()).toHaveAttribute("readonly");
  });
  it("autoFocus focuses the field, inputRef points at it, onFocus fires", () => {
    const onFocus = vi.fn();
    const { inputRef } = setup({ autoFocus: true, onFocus });
    expect(inputRef.current).toBe(field());
    expect(field()).toHaveFocus();
    expect(onFocus).toHaveBeenCalled();
  });
  it("the add slot sits left of the field and the attachment row above it", () => {
    setup({ add: <button type="button">plus</button>, attachment: <div>chip</div> });
    const plus = screen.getByText("plus");
    const chip = screen.getByText("chip");
    expect(plus.compareDocumentPosition(field()) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
    expect(chip.compareDocumentPosition(plus) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });
  it("the order is +, the field, the tools, Send, and Stop in Send's place; the tools have an element of their own", () => {
    const tools = (
      <>
        <button type="button">first tool</button>
        <button type="button">last tool</button>
      </>
    );
    const { rerender } = setup({ add: <button type="button">plus</button>, tools });
    const order = () => [...field().closest("form")!.querySelectorAll("button, textarea")].map((el) => el.getAttribute("aria-label") ?? el.textContent);
    expect(order()).toEqual(["plus", "Ask a question…", "first tool", "last tool", "Send"]);
    expect(screen.getByText("last tool").parentElement!.lastElementChild).toBe(screen.getByText("last tool"));
    rerender({ running: { onStop: () => {}, stopRef: createRef(), label: "Stop" } });
    expect(order()).toEqual(["plus", "Ask a question…", "first tool", "last tool", "Stop"]);
  });
  it("only a box with tools has a second row when it is narrow", () => {
    const secondRow = () => [...field().closest("form")!.querySelectorAll("*")].filter((el) => el.getAttribute("class")?.includes("@max-[480px]:"));
    const { rerender } = setup({ add: <button type="button">plus</button> });
    expect(secondRow()).toEqual([]);
    rerender({ tools: <button type="button">tool</button> });
    expect(secondRow()).toEqual([
      screen.getByText("plus").parentElement,
      field(),
      screen.getByText("tool").parentElement,
      screen.getByRole("button", { name: "Send" }),
    ]);
    expect(field().closest("form")!.parentElement).toHaveClass("@container");
  });
  it("the field is a single row that sizes itself", () => {
    setup();
    expect(field()).toHaveAttribute("rows", "1");
    expect(field().className).toContain("field-sizing-content");
  });
  it("a plain button in a slot does not submit the question", () => {
    const { onSubmit } = setup({ add: <button type="button">plus</button>, tools: <button type="button">tool</button>, attachment: <button type="button">cancel</button> });
    fireEvent.click(screen.getByText("plus"));
    fireEvent.click(screen.getByText("tool"));
    fireEvent.click(screen.getByText("cancel"));
    expect(onSubmit).not.toHaveBeenCalled();
  });
});

describe("Composer auto-grow fallback", () => {
  function stubScroll(el: HTMLTextAreaElement, height: number) {
    Object.defineProperty(el, "scrollHeight", { configurable: true, get: () => height });
  }
  function Harness({ initial }: { initial: string }) {
    const [v, setV] = useState(initial);
    return (
      <>
        <Composer value={v} onChange={setV} onSubmit={() => {}} canSend inputRef={ref} />
        <button type="button" onClick={() => setV("from outside")}>
          fill
        </button>
      </>
    );
  }
  const ref = createRef<HTMLTextAreaElement>();

  it("sets the height from scrollHeight on mount and when the value changes from outside", () => {
    vi.stubGlobal("CSS", { supports: () => false });
    const proto = HTMLTextAreaElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "scrollHeight");
    Object.defineProperty(proto, "scrollHeight", { configurable: true, get: () => 77 });
    try {
      render(<Harness initial="" />);
      expect(field().style.height).toBe("77px");
      field().style.height = "5px";
      fireEvent.click(screen.getByText("fill"));
      expect(field().style.height).toBe("77px");
    } finally {
      if (desc) Object.defineProperty(proto, "scrollHeight", desc);
      else delete (proto as unknown as Record<string, unknown>).scrollHeight;
    }
  });
  it("shrinks again when the content gets shorter", () => {
    vi.stubGlobal("CSS", { supports: () => false });
    const proto = HTMLTextAreaElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, "scrollHeight");
    let content = 200;
    // A real textarea reports at least its current height, so it can only shrink after the height is reset to auto.
    Object.defineProperty(proto, "scrollHeight", {
      configurable: true,
      get(this: HTMLTextAreaElement) {
        return this.style.height === "auto" ? content : Math.max(content, parseInt(this.style.height || "0", 10));
      },
    });
    try {
      render(<Harness initial="" />);
      expect(field().style.height).toBe("200px");
      content = 40;
      fireEvent.click(screen.getByText("fill"));
      expect(field().style.height).toBe("40px");
    } finally {
      if (desc) Object.defineProperty(proto, "scrollHeight", desc);
      else delete (proto as unknown as Record<string, unknown>).scrollHeight;
    }
  });
  it("leaves the height alone where field-sizing is supported", () => {
    vi.stubGlobal("CSS", { supports: () => true });
    const { inputRef } = setup();
    stubScroll(inputRef.current!, 99);
    fireEvent.change(field(), { target: { value: "more" } });
    expect(field().style.height).toBe("");
  });
});
