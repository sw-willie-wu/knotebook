import { act, createEvent, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { BookMarked } from "@/components/ui/icon-book-marked";
import { ScopeSwitch } from "./ScopeSwitch";

const ALL = "Looking in: All notes";
const REFERENCES = "Looking in: References only";
const ALL_HINT = "Answers look in every note you can read. Click to look only in this conversation's references.";
const REFERENCES_HINT = "Answers look only in this conversation's references. Click to look in all notes.";

const button = () => screen.getByRole("button");
const icon = () => button().querySelector("svg")!.getAttribute("data-icon");

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

describe("ScopeSwitch", () => {
  it.each([
    [false, ALL, "funnel-off"],
    [true, REFERENCES, "funnel"],
  ])("references only %s: named %s, drawn as %s, with no visible text, title or pressed state", (referencesOnly, name, drawn) => {
    render(<ScopeSwitch referencesOnly={referencesOnly} onChange={() => {}} className="" />);
    expect(button()).toHaveAccessibleName(name);
    expect(icon()).toBe(drawn);
    expect(button()).toHaveTextContent(/^$/);
    expect(button()).not.toHaveAttribute("title");
    expect(button()).not.toHaveAttribute("aria-pressed");
    const bubbleIcon = render(<BookMarked />).container.querySelector("svg")!;
    expect(button().querySelector("svg")!.innerHTML).not.toBe(bubbleIcon.innerHTML);
  });

  it("in Traditional Chinese", async () => {
    await i18n.changeLanguage("zh-TW");
    const view = render(<ScopeSwitch referencesOnly={false} onChange={() => {}} className="" />);
    expect(button()).toHaveAccessibleName("查找範圍：所有筆記");
    view.rerender(<ScopeSwitch referencesOnly onChange={() => {}} className="" />);
    expect(button()).toHaveAccessibleName("查找範圍：只查參考資料");
  });

  it.each([
    [false, ALL_HINT],
    [true, REFERENCES_HINT],
  ])("references only %s: keyboard focus shows the tooltip, which describes the button", async (referencesOnly, hint) => {
    render(<ScopeSwitch referencesOnly={referencesOnly} onChange={() => {}} className="" />);
    expect(screen.queryByRole("tooltip")).toBeNull();
    act(() => button().focus());
    expect(await screen.findByRole("tooltip")).toHaveTextContent(hint);
    expect(button()).toHaveAccessibleDescription(hint);
  });

  it("the pointer resting on it shows the tooltip", async () => {
    render(<ScopeSwitch referencesOnly={false} onChange={() => {}} className="" />);
    fireEvent.pointerMove(button(), { pointerType: "mouse" });
    expect(await screen.findByRole("tooltip")).toHaveTextContent(ALL_HINT);
  });

  it("a press asks for the other state, both ways; its size classes stay the same", () => {
    const onChange = vi.fn();
    function Host() {
      const [value, setValue] = useState(false);
      return <ScopeSwitch referencesOnly={value} onChange={(next) => (onChange(next), setValue(next))} className="shrink-0" />;
    }
    render(<Host />);
    const before = button().className;
    fireEvent.click(button());
    expect(button()).toHaveAccessibleName(REFERENCES);
    expect(button().className).toBe(before);
    fireEvent.click(button());
    expect(onChange.mock.calls).toEqual([[true], [false]]);
  });

  it("plain carries only the given classes", () => {
    render(<ScopeSwitch plain referencesOnly={false} onChange={() => {}} className="rounded-sm p-1" />);
    expect(button().className).toBe("rounded-sm p-1");
  });

  it.each([true, false])("keepFocus %s decides whether the press may move the focus", (keepFocus) => {
    render(<ScopeSwitch keepFocus={keepFocus} referencesOnly={false} onChange={() => {}} className="" />);
    const down = createEvent.pointerDown(button());
    fireEvent(button(), down);
    expect(down.defaultPrevented).toBe(keepFocus);
  });
});
