import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { INSTRUCT_ACTION_ID } from "@knotebook/shared";
import i18n from "@/i18n";
import type { AiRequest } from "./AiSession";
import { SaveInstructionButton } from "./SaveInstructionButton";

// The dialog's lazy chunk fails to load: an inline error in place, nothing around it is replaced.
// `vi.mock` applies to the whole file, hence a separate file (as in NoteMenu.transfer-lazy-error.test.tsx).
vi.mock("@/settings/PersonalAiActionDialog", () =>
  Promise.reject(new TypeError("Failed to fetch dynamically imported module: http://localhost/assets/PersonalAiActionDialog-abc.js")),
);

const REQUEST: AiRequest = {
  actionId: INSTRUCT_ACTION_ID,
  actionName: "Instruct",
  kind: "instruct",
  applyMode: "preview",
  text: "alpha",
  instruction: "rewrite as a list",
};

describe("SaveInstructionButton: dialog chunk fails to load", () => {
  const reload = vi.fn();
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    sessionStorage.clear();
    sessionStorage.setItem("knotebook:chunk-reload:saveInstructionDialog", "1");
    vi.stubGlobal("location", { ...window.location, reload });
    vi.spyOn(console, "error").mockImplementation(() => {});
  });
  afterEach(() => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    sessionStorage.clear();
    reload.mockClear();
  });

  it("a failed dialog chunk shows an inline error in the result row", async () => {
    render(
      <div data-testid="row">
        <SaveInstructionButton request={REQUEST} />
        <button type="button">Apply</button>
      </div>,
    );
    fireEvent.click(screen.getByRole("button", { name: "Save as my action" }));
    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(i18n.t("app.chunkLoadError"));
    expect(screen.getByRole("button", { name: "Try again" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Apply" })).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Save as my action" })).toBeInTheDocument();
    expect(reload).not.toHaveBeenCalled();
  });
});
