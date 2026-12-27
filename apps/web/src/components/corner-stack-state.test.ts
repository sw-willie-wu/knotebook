import { afterEach, describe, expect, it } from "vitest";
import { focusCornerBubble } from "./corner-stack-state";

function stack(side: "first" | "second" | null, testids: string[]): HTMLElement {
  const part = document.createElement("div");
  if (side !== null) part.setAttribute("data-split-side", side);
  for (const id of testids) {
    const button = document.createElement("button");
    button.setAttribute("data-testid", id);
    part.append(button);
  }
  document.body.append(part);
  return part;
}

const inside = (part: HTMLElement, testid: string) => part.querySelector<HTMLElement>(`[data-testid="${testid}"]`)!;

describe("focusCornerBubble", () => {
  afterEach(() => {
    document.body.replaceChildren();
  });

  it("focuses the bubble in the view it is called for, not the first one in the page", () => {
    const first = stack("first", ["corner-toggle", "comments-bubble"]);
    const second = stack("second", ["corner-toggle", "comments-bubble"]);
    focusCornerBubble("comments-bubble", "second");
    expect(inside(second, "comments-bubble")).toHaveFocus();
    focusCornerBubble("comments-bubble", "first");
    expect(inside(first, "comments-bubble")).toHaveFocus();
  });

  it("with that view's stack collapsed, focuses that view's toggle even when the other view shows the bubble", () => {
    stack("first", ["corner-toggle", "versions-bubble"]);
    const second = stack("second", ["corner-toggle"]);
    focusCornerBubble("versions-bubble", "second");
    expect(inside(second, "corner-toggle")).toHaveFocus();
  });

  it("outside the compare view's shell, looks in the whole page", () => {
    const alone = stack(null, ["corner-toggle", "chat-bubble"]);
    focusCornerBubble("chat-bubble", "first");
    expect(inside(alone, "chat-bubble")).toHaveFocus();
  });
});
