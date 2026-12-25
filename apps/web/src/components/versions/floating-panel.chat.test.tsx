import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { useState, type ReactNode } from "react";
import { ChatPanelProvider, NOOP_CHAT_PANEL, type ChatPanelContextValue } from "@/lib/chat-panel-context";
import { stubLayoutTier, type LayoutTier } from "@/test/layout-tier";
import { useFloatingPanelDismiss } from "./floating-panel";

function Row({ open, children }: { open: boolean; children?: ReactNode }) {
  const { onKeyDown } = useFloatingPanelDismiss();
  return (
    <div data-testid="row" onKeyDown={onKeyDown}>
      <button type="button" data-testid="chat-bubble">bubble</button>
      <span data-testid="state">{open ? "open" : "closed"}</span>
      {open && (
        <div data-chat-panel-slot="">
          <textarea aria-label="composer" />
        </div>
      )}
      <p data-testid="note-body" tabIndex={0}>body</p>
      {children}
    </div>
  );
}

function Host({ children }: { children?: ReactNode }) {
  const [open, setOpen] = useState(true);
  const value: ChatPanelContextValue = { ...NOOP_CHAT_PANEL, enabled: true, panelOpen: open, mode: open ? "panel" : null, close: () => setOpen(false) };
  return (
    <ChatPanelProvider value={value}>
      <Row open={open}>{children}</Row>
    </ChatPanelProvider>
  );
}

function setup(tier: LayoutTier = "overlay", extra?: ReactNode) {
  stubLayoutTier(tier);
  render(<Host>{extra}</Host>);
}

describe("floating panel Esc: chat", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("Esc inside the panel closes it and puts focus on the chat bubble", () => {
    setup();
    fireEvent.keyDown(screen.getByLabelText("composer"), { key: "Escape" });
    expect(screen.getByTestId("state")).toHaveTextContent("closed");
    expect(screen.getByTestId("chat-bubble")).toHaveFocus();
  });

  it("does not close while an input method composition is running", () => {
    setup();
    fireEvent.keyDown(screen.getByLabelText("composer"), { key: "Escape", isComposing: true });
    fireEvent.keyDown(screen.getByLabelText("composer"), { key: "Escape", keyCode: 229 });
    expect(screen.getByTestId("state")).toHaveTextContent("open");
  });

  it("does not close in the docked tier", () => {
    setup("docked");
    fireEvent.keyDown(screen.getByLabelText("composer"), { key: "Escape" });
    expect(screen.getByTestId("state")).toHaveTextContent("open");
  });

  it("does not close for a key pressed outside the panel", () => {
    setup();
    fireEvent.keyDown(screen.getByTestId("note-body"), { key: "Escape" });
    expect(screen.getByTestId("state")).toHaveTextContent("open");
  });

  it("does not close while a menu is open", () => {
    setup("overlay", <div role="menu" />);
    fireEvent.keyDown(screen.getByLabelText("composer"), { key: "Escape" });
    expect(screen.getByTestId("state")).toHaveTextContent("open");
  });

  it("closes even with unsent text in the composer (unlike the comment draft)", () => {
    setup();
    const composer = screen.getByLabelText("composer");
    fireEvent.change(composer, { target: { value: "half a question" } });
    fireEvent.keyDown(composer, { key: "Escape" });
    expect(screen.getByTestId("state")).toHaveTextContent("closed");
  });
});
