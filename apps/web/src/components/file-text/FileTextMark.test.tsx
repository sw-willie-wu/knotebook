import { beforeEach, describe, expect, it } from "vitest";
import { act, fireEvent, render, screen } from "@testing-library/react";
import type { FileTextStateDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { FileTextMark } from "./FileTextMark";
import { fileTextSentence } from "./file-text-copy";

const encrypted: FileTextStateDto = { state: "failed", reason: "encrypted" };
const sentence = () => fileTextSentence(i18n.t, encrypted)!;

beforeEach(async () => {
  await i18n.changeLanguage("en");
});

describe("FileTextMark", () => {
  it("shows nothing without a state and for a file that was read", () => {
    const { container, rerender } = render(<FileTextMark />);
    expect(container).toBeEmptyDOMElement();
    rerender(<FileTextMark state={{ state: "done" }} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("a spinner while pending, a warning icon otherwise, named with the whole sentence", () => {
    const { rerender } = render(<FileTextMark state={{ state: "pending" }} />);
    const mark = () => screen.getByRole("button");
    expect(mark()).toHaveAccessibleName(i18n.t("fileText.pending"));
    expect(mark().querySelector('[data-icon="loader-circle"]')).toHaveClass("motion-safe:animate-spin");
    for (const state of [encrypted, { state: "partial", reason: "length", readPages: 1, pageCount: null, unrecognizedPages: 0 }] as const) {
      rerender(<FileTextMark state={state} />);
      expect(mark()).toHaveAccessibleName(fileTextSentence(i18n.t, state)!);
      expect(mark().querySelector('[data-icon="circle-alert"]')).not.toBeNull();
    }
  });

  it("opens on keyboard focus and closes on Esc; the sentence isn't also a description", () => {
    render(<FileTextMark state={encrypted} />);
    const mark = screen.getByRole("button");
    act(() => mark.focus());
    expect(screen.getByRole("tooltip")).toHaveTextContent(sentence());
    expect(mark).not.toHaveAttribute("aria-describedby");
    fireEvent.keyDown(document, { key: "Escape" });
    expect(screen.queryByRole("tooltip")).toBeNull();
  });

  it("a tap opens it and it stays open; a tap elsewhere closes it", async () => {
    render(
      <>
        <FileTextMark state={encrypted} />
        <p>elsewhere</p>
      </>,
    );
    const mark = screen.getByRole("button");
    const tap = (el: Element) => {
      fireEvent.pointerDown(el, { pointerType: "touch" });
      fireEvent.pointerUp(el, { pointerType: "touch" });
      // Browsers focus a tapped button after the pointer events and before the click, so the tooltip is already open at the click.
      if (el instanceof HTMLButtonElement) fireEvent.focus(el);
      fireEvent.click(el, { pointerType: "touch" });
    };
    tap(mark);
    expect(screen.getByRole("tooltip")).toHaveTextContent(sentence());
    // A second tap closes on the press and opens again on the click.
    tap(mark);
    expect(screen.getByRole("tooltip")).toBeInTheDocument();
    // Radix listens for outside presses from the next task on.
    await act(() => new Promise((resolve) => setTimeout(resolve, 0)));
    tap(screen.getByText("elsewhere"));
    expect(screen.queryByRole("tooltip")).toBeNull();
  });
});
