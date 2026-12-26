import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import i18n from "@/i18n";
import { ConfirmDialog } from "./confirm-dialog";

function setup(props: Partial<React.ComponentProps<typeof ConfirmDialog>> = {}) {
  const onConfirm = vi.fn();
  const onOpenChange = vi.fn();
  render(
    <ConfirmDialog
      open
      onOpenChange={onOpenChange}
      title="Remove it?"
      description="This cannot be undone."
      confirmLabel="Remove"
      cancelLabel="Keep"
      onConfirm={onConfirm}
      {...props}
    />,
  );
  return { onConfirm, onOpenChange };
}

describe("ConfirmDialog", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });
  afterEach(() => {
    cleanup();
  });

  it("renders Cancel before the confirm button and focuses Cancel first", () => {
    setup();
    const buttons = screen.getAllByRole("button");
    const cancel = screen.getByRole("button", { name: "Keep" });
    const confirm = screen.getByRole("button", { name: "Remove" });
    expect(buttons.indexOf(cancel)).toBeLessThan(buttons.indexOf(confirm));
    expect(cancel).toHaveFocus();
  });

  it("focuses Cancel even when the body has an earlier tabbable control", () => {
    setup({ children: <input type="checkbox" aria-label="Body option" /> });
    expect(screen.getByRole("button", { name: "Keep" })).toHaveFocus();
  });

  it("ignores outside clicks when dismissOnOutside is false", () => {
    const { onOpenChange } = setup({ dismissOnOutside: false });
    fireEvent.pointerDown(document.body);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("renders a trigger that opens the dialog", () => {
    const onOpenChange = vi.fn();
    render(
      <ConfirmDialog
        open={false}
        onOpenChange={onOpenChange}
        title="Remove it?"
        confirmLabel="Remove"
        onConfirm={vi.fn()}
        trigger={<button type="button">Open it</button>}
      />,
    );
    fireEvent.click(screen.getByRole("button", { name: "Open it" }));
    expect(onOpenChange).toHaveBeenCalledWith(true);
  });

  it("renders extra actions between Cancel and the confirm button", () => {
    setup({ extraActions: <button type="button">Discard</button> });
    const buttons = screen.getAllByRole("button");
    const order = ["Keep", "Discard", "Remove"].map((name) => buttons.indexOf(screen.getByRole("button", { name })));
    expect(order).toEqual([...order].sort((a, b) => a - b));
  });

  it("uses one footer layout: Cancel first in a row on wide screens, reversed stack on a phone", () => {
    setup();
    const footer = screen.getByRole("button", { name: "Keep" }).parentElement as HTMLElement;
    expect(footer.className).toContain("flex-col-reverse");
    expect(footer.className).toContain("sm:flex-row");
    expect(footer.className).toContain("gap-2");
  });

  it("styles the confirm button by variant", () => {
    setup({ variant: "destructive" });
    expect(screen.getByRole("button", { name: "Remove" }).className).toContain("bg-destructive");
  });

  it("uses the brandDeep style by default", () => {
    setup();
    const className = screen.getByRole("button", { name: "Remove" }).className;
    expect(className).toContain("bg-brand-deep");
    expect(className).not.toContain("bg-destructive");
  });

  it("calls onConfirm", () => {
    const { onConfirm } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Remove" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("closes through Cancel and Esc when idle", () => {
    const { onOpenChange } = setup();
    fireEvent.click(screen.getByRole("button", { name: "Keep" }));
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    expect(onOpenChange).toHaveBeenCalledTimes(2);
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("while pending disables both buttons and ignores Esc, outside click and the close button", () => {
    const { onOpenChange } = setup({ pending: true });
    expect(screen.getByRole("button", { name: "Keep" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Remove" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Close" })).toBeDisabled();
    fireEvent.keyDown(screen.getByRole("dialog"), { key: "Escape" });
    fireEvent.pointerDown(document.body);
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("falls back to the common Cancel label", () => {
    setup({ cancelLabel: undefined });
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
  });

  it("confirmDisabled disables only the confirm button", () => {
    setup({ confirmDisabled: true });
    expect(screen.getByRole("button", { name: "Remove" })).toBeDisabled();
    expect(screen.getByRole("button", { name: "Keep" })).toBeEnabled();
  });
});
