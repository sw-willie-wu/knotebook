import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18n from "@/i18n";
import { stubLayoutTier } from "@/test/layout-tier";
import { SearchHelpButton } from "./SearchHelpButton";

beforeEach(() => i18n.changeLanguage("en"));
afterEach(() => vi.unstubAllGlobals());

const button = () => screen.getByRole("button", { name: "Search syntax", hidden: true });

describe.each(["docked", "phone"] as const)("SearchHelpButton (%s)", (tier) => {
  beforeEach(() => void stubLayoutTier(tier));

  it("opens the list of what can be typed; Escape closes it and focus goes back to the button", async () => {
    render(<SearchHelpButton className="" iconClassName="" />);
    expect(button()).toHaveAttribute("aria-expanded", "false");
    fireEvent.click(button());
    const help = await screen.findByRole("dialog", { name: "Search syntax" });
    expect(button()).toHaveAttribute("aria-expanded", "true");
    expect(within(help).getAllByRole("term").map((e) => e.textContent)).toEqual([
      "drilling density",
      "+drilling density",
      "drilling -monitoring",
      '"drilling rig"',
      "+drilling OR density",
      "intitle:drilling",
      "filetype:pdf drilling",
      '"-5"',
    ]);
    fireEvent.keyDown(document.activeElement ?? document.body, { key: "Escape" });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    await waitFor(() => expect(button()).toHaveFocus());
  });
});

it("the button also closes it", async () => {
  stubLayoutTier("docked");
  render(<SearchHelpButton className="" iconClassName="" />);
  fireEvent.click(button());
  await screen.findByRole("dialog", { name: "Search syntax" });
  fireEvent.pointerDown(button());
  fireEvent.click(button());
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  expect(button()).toHaveAttribute("aria-expanded", "false");
});
