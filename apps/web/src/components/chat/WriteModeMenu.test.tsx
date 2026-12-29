import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatWriteMode } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { ManagementShell } from "@/components/management/ManagementShell";
import { stubLayoutTier } from "@/test/layout-tier";
import { pressTrigger } from "@/test/menu-trigger";
import { WriteModeMenu } from "./WriteModeMenu";

const trigger = () => screen.getByRole("button", { hidden: true });
const icon = () => trigger().querySelector("svg")!.getAttribute("data-icon");
const row = (name: string) => screen.getByRole("menuitemradio", { name });

let goBack: () => void;
function Probe() {
  const { pathname, state } = useLocation();
  const navigate = useNavigate();
  goBack = () => void navigate(-1);
  return (
    <>
      <output data-testid="location">{JSON.stringify({ pathname, state })}</output>
      {pathname === "/settings/chat" && (
        <ManagementShell title="Settings" items={[{ to: "/settings/chat", label: "Chat" }]} onOpenChange={() => {}}>
          <p>Chat settings</p>
        </ManagementShell>
      )}
    </>
  );
}

function show(over: { mode?: ChatWriteMode; groupsAutomatic?: boolean } = {}) {
  const onChange = vi.fn();
  const ui = (mode: ChatWriteMode | undefined) => (
    <MemoryRouter initialEntries={["/chat/c1"]}>
      <form>
        <WriteModeMenu mode={mode} groupsAutomatic={over.groupsAutomatic ?? true} onChange={onChange} side="top" />
      </form>
      <Probe />
    </MemoryRouter>
  );
  const view = render(ui("mode" in over ? over.mode : "ask"));
  return { onChange, say: (mode: ChatWriteMode) => view.rerender(ui(mode)) };
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  stubLayoutTier("docked");
});
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe("WriteModeMenu", () => {
  it.each([
    ["ask", "Writing notes: Ask", "hand"],
    ["auto", "Writing notes: Automatic", "zap"],
    ["custom", "Writing notes: Custom", "sliders"],
  ] as const)("%s has its own name and icon; only automatic has the accent colour, and none a tint behind it", (mode, name, drawn) => {
    show({ mode });
    expect(trigger()).toHaveAccessibleName(name);
    expect(icon()).toBe(drawn);
    expect(trigger().classList.contains("text-brand")).toBe(mode === "auto");
    expect(trigger().classList.contains("text-muted-foreground")).toBe(mode !== "auto");
    expect([...trigger().classList].filter((c) => c.startsWith("bg-"))).toEqual([]);
  });

  it("until the mode is known it is drawn as ask and disabled, and stays the same element", () => {
    const { say } = show({ mode: undefined });
    const before = trigger();
    expect(before).toBeDisabled();
    expect(icon()).toBe("hand");
    say("auto");
    expect(trigger()).toBe(before);
    expect(before).toBeEnabled();
  });

  it("the menu names each mode with what it does and ticks the current one; another is reported, the same one isn't", async () => {
    const { onChange } = show({ mode: "auto" });
    pressTrigger(trigger());
    const menu = await screen.findByRole("menu");
    expect(within(menu).getByText("How this conversation writes notes")).toBeInTheDocument();
    expect(within(menu).getAllByRole("menuitemradio").map((r) => r.getAttribute("aria-checked"))).toEqual(["false", "true", "false"]);
    expect(row("Ask")).toHaveAccessibleDescription("You see it first; it's written when you say so");
    expect(row("Automatic")).toHaveAccessibleDescription("Writes at once; asks first for a note or group you didn't point to, and for your first new note in a group.");
    expect(row("Custom")).toHaveAccessibleDescription("As you chose in Settings → Chat");
    expect(within(menu).queryByText(/This site doesn't let AI/)).toBeNull();
    fireEvent.click(row("Automatic"));
    expect(onChange).not.toHaveBeenCalled();
    pressTrigger(trigger());
    fireEvent.click(await screen.findByRole("menuitemradio", { name: "Custom" }));
    expect(onChange).toHaveBeenCalledExactlyOnceWith("custom");
  });

  it("with the site switch off, automatic says group notes still ask, and the menu says why", async () => {
    show({ groupsAutomatic: false });
    pressTrigger(trigger());
    const menu = await screen.findByRole("menu");
    expect(row("Automatic")).toHaveAccessibleDescription("Writes at once; group and shared notes still ask first");
    const reason = within(menu).getByText("This site doesn't let AI write to group or shared notes on its own.");
    expect(reason.parentElement!.querySelector("svg")).toHaveAttribute("data-icon", "lock");
  });

  it.each(["docked", "phone"] as const)("Change what Custom does opens the chat settings themselves over the conversation, and Back returns to it (%s)", async (tier) => {
    stubLayoutTier(tier);
    show();
    pressTrigger(trigger());
    await act(async () => {
      fireEvent.click(await screen.findByRole("menuitem", { name: "Change what Custom does in Settings" }));
    });
    const location = () => JSON.parse(screen.getByTestId("location").textContent!) as { pathname: string; state: Record<string, unknown> | null };
    expect(location()).toMatchObject({ pathname: "/settings/chat", state: { backgroundLocation: { pathname: "/chat/c1" } } });
    const card = screen.getByText("Chat settings").closest("[data-management-card]");
    expect(card).toHaveClass("flex");
    expect(card).not.toHaveClass("hidden");
    await act(async () => goBack());
    expect(location().pathname).toBe("/chat/c1");
    expect(screen.queryByText("Chat settings")).toBeNull();
  });

  it.each([
    [292, "292px"],
    [353, "353px"],
    [354, "312px"],
    [640, "312px"],
  ])("in a box %s px wide inside, the menu is %s wide", async (inner, width) => {
    vi.spyOn(HTMLFormElement.prototype, "clientWidth", "get").mockReturnValue(inner);
    show();
    pressTrigger(trigger());
    expect((await screen.findByRole("menu")).style.getPropertyValue("--menu-width")).toBe(width);
  });

  it("on a phone it is a bottom sheet with one title", async () => {
    stubLayoutTier("phone");
    show();
    pressTrigger(trigger());
    const menu = await screen.findByRole("menu");
    expect(menu).toHaveAttribute("data-menu-sheet");
    expect(within(menu).getAllByText("How this conversation writes notes")).toHaveLength(1);
  });
});
