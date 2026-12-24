import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { INSTRUCT_ACTION_ID } from "@knotebook/shared";
import i18n from "@/i18n";
import type { AiRequest } from "./AiSession";
import { SaveInstructionButton } from "./SaveInstructionButton";

// `vi.mock` applies to the whole file, hence a separate file (as in SelectionAiResult.lazy.test.tsx).
const loaded = vi.hoisted(() => ({ factoryRuns: 0 }));

vi.mock("@/settings/PersonalAiActionDialog", () => {
  loaded.factoryRuns += 1;
  return {
    PersonalAiActionDialog: ({ open, fixedInstruction }: { open: boolean; fixedInstruction?: string }) =>
      open ? <div role="dialog">{fixedInstruction}</div> : null,
  };
});

const REQUEST: AiRequest = {
  actionId: INSTRUCT_ACTION_ID,
  actionName: "Instruct",
  kind: "instruct",
  applyMode: "preview",
  text: "alpha",
  instruction: "rewrite as a list",
};

describe("SaveInstructionButton: dialog chunk", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("the dialog module is loaded only on click", async () => {
    render(<SaveInstructionButton request={REQUEST} />);
    expect(loaded.factoryRuns).toBe(0);
    fireEvent.click(screen.getByRole("button", { name: "Save as my action" }));
    expect(await screen.findByRole("dialog")).toHaveTextContent("rewrite as a list");
    expect(loaded.factoryRuns).toBe(1);
  });
});
