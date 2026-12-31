import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { NoteHeaderButton, UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { SESSION_QUERY_KEY } from "@/auth/useSession";
import { dismissAllToasts, Toaster } from "@/components/ui/toast";
import { stubLayoutTier } from "@/test/layout-tier";
import { SettingsHeaderButtonsSection } from "./SettingsHeaderButtonsSection";

const ALICE: UserDto = {
  id: "u-alice", email: "alice@example.com", handle: "alice", displayName: "Alice",
  isAdmin: false, mustChangePassword: false, hasPassword: true, autoVersions: true, noteHeaderButtons: ["favorite", "width"], avatar: null,
};
const ALL: NoteHeaderButton[] = ["favorite", "width", "copy_link", "add_tag", "present", "compare", "ai_edits", "export", "move_to", "copy_to"];

const json = (status: number, body: unknown) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

function setup(noteHeaderButtons: NoteHeaderButton[] = ["favorite", "width"]) {
  let stored = noteHeaderButtons;
  const sent: NoteHeaderButton[][] = [];
  const held: Array<(response?: Response) => void> = [];
  const server = { hold: false, meDown: false };
  vi.stubGlobal("fetch", async (input: RequestInfo | URL, init?: RequestInit) => {
    if (init?.method !== "PATCH" && server.meDown) return json(500, { error: { code: "internal", message: "x" } });
    if (init?.method !== "PATCH") return json(200, { ...ALICE, noteHeaderButtons: stored });
    expect(String(input)).toBe("/api/auth/profile");
    const body = JSON.parse(String(init.body)) as { noteHeaderButtons: NoteHeaderButton[] };
    expect(Object.keys(body)).toEqual(["noteHeaderButtons"]);
    sent.push(body.noteHeaderButtons);
    const custom = server.hold ? await new Promise<Response | undefined>((resolve) => held.push(resolve)) : undefined;
    if (custom) return custom;
    stored = body.noteHeaderButtons;
    return json(200, { ...ALICE, noteHeaderButtons: stored });
  });
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false, staleTime: Infinity }, mutations: { retry: false } } });
  queryClient.setQueryData(SESSION_QUERY_KEY, { ...ALICE, noteHeaderButtons });
  const view = render(
    <QueryClientProvider client={queryClient}>
      <SettingsHeaderButtonsSection />
      <Toaster />
    </QueryClientProvider>,
  );
  const cached = () => queryClient.getQueryData<UserDto>(SESSION_QUERY_KEY)!.noteHeaderButtons;
  return { sent, held, server, cached, view };
}

const region = (name: string) => screen.getByRole("region", { name });
const names = (name: string) => within(region(name)).queryAllByRole("checkbox").map((box) => box.getAttribute("aria-label"));
const box = (name: string) => screen.getByRole("checkbox", { name });
const button = (name: string) => screen.getByRole("button", { name });
/** The change is shown in the next task, not within the click. */
const press = (el: HTMLElement) => act(async () => {
  fireEvent.click(el);
  await new Promise((resolve) => setTimeout(resolve));
});
const HEADER = "In the header";
const MENU = "In the ⋮ menu";

beforeEach(async () => {
  await i18n.changeLanguage("en");
  dismissAllToasts();
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("header buttons settings", () => {
  it("lists the choice in its order and the rest in theirs; Delete, Share and ⋮ are not on offer", () => {
    setup(["export", "favorite"]);
    expect(names(HEADER)).toEqual(["Export", "Favorite"]);
    expect(names(MENU)).toEqual(["Width", "Copy link", "Add tag", "Present", "Compare side by side", "AI edit history", "Move to", "Copy to"]);
    expect(screen.queryByText("Delete")).toBeNull();
  });

  it("ticking saves at once and puts the button last; focus stays on its box", async () => {
    const { sent } = setup();
    box("Export").focus();
    await press(box("Export"));
    expect(names(HEADER)).toEqual(["Favorite", "Width", "Export"]);
    expect(box("Export")).toHaveFocus();
    await waitFor(() => expect(sent).toEqual([["favorite", "width", "export"]]));
  });

  it("unticking the last one saves an empty list and says what is left", async () => {
    const { sent } = setup(["favorite"]);
    await press(box("Favorite"));
    expect(screen.getByText("No buttons here. The header has only Share and ⋮.")).toBeInTheDocument();
    expect(box("Favorite")).toHaveFocus();
    await waitFor(() => expect(sent).toEqual([[]]));
  });

  it("with everything in the header the second list is gone", () => {
    setup(ALL);
    expect(screen.queryByRole("region", { name: MENU })).toBeNull();
  });

  it("arrows move one step; at an end focus goes to the other arrow", async () => {
    const { sent } = setup(["favorite", "width", "export"]);
    expect(button("Move Favorite up")).toBeDisabled();
    expect(button("Move Export down")).toBeDisabled();
    await press(button("Move Export up"));
    expect(names(HEADER)).toEqual(["Favorite", "Export", "Width"]);
    expect(button("Move Export up")).toHaveFocus();
    await press(button("Move Export up"));
    expect(names(HEADER)).toEqual(["Export", "Favorite", "Width"]);
    expect(button("Move Export down")).toHaveFocus();
    await waitFor(() => expect(sent).toEqual([["favorite", "export", "width"], ["export", "favorite", "width"]]));
  });

  it("Restore defaults is off while the defaults are in use", async () => {
    const { sent } = setup(["width", "favorite"]);
    await press(button("Restore defaults"));
    expect(names(HEADER)).toEqual(["Favorite", "Width"]);
    expect(button("Restore defaults")).toBeDisabled();
    expect(box("Favorite")).toHaveFocus();
    await waitFor(() => expect(sent).toEqual([["favorite", "width"]]));
  });

  it("marks the two a phone shows, passing over the ones it can't", () => {
    setup(["width", "compare", "export", "favorite", "present"]);
    const marked = screen.getAllByText("Also on phones").map((el) => within(el.closest("li")!).getByRole("checkbox").getAttribute("aria-label"));
    expect(marked).toEqual(["Export", "Favorite"]);
  });
});

describe("dragging", () => {
  const grips = () => [...document.querySelectorAll<HTMLElement>("[data-pinned] [aria-hidden=true].touch-none")];
  const pointer = (type: string, clientY: number, pointerId = 1) => act(() => void window.dispatchEvent(Object.assign(new MouseEvent(type, { clientY }), { pointerId })));
  function start(index: number) {
    document.querySelectorAll("[data-pinned] > li").forEach((li) => {
      li.getBoundingClientRect = () => new DOMRect(0, [...li.parentElement!.children].indexOf(li) * 44, 400, 44);
    });
    fireEvent(grips()[index]!, Object.assign(new MouseEvent("pointerdown", { bubbles: true, cancelable: true, button: 0 }), { pointerId: 1 }));
  }

  it("reorders while moving and saves once on release", async () => {
    const { sent } = setup(["favorite", "width", "export"]);
    start(0);
    pointer("pointermove", 60);
    expect(names(HEADER)).toEqual(["Width", "Favorite", "Export"]);
    pointer("pointermove", 500);
    expect(names(HEADER)).toEqual(["Width", "Export", "Favorite"]);
    expect(sent).toEqual([]);
    pointer("pointerup", 500);
    await waitFor(() => expect(sent).toEqual([["width", "export", "favorite"]]));
  });

  it("a cancelled drag, and one that ends where it began, save nothing", async () => {
    const { sent } = setup(["favorite", "width"]);
    start(0);
    pointer("pointermove", 60);
    pointer("pointercancel", 60);
    expect(names(HEADER)).toEqual(["Favorite", "Width"]);
    start(0);
    pointer("pointermove", 60);
    pointer("pointermove", 10);
    pointer("pointerup", 10);
    await act(async () => {});
    expect(sent).toEqual([]);
  });

  it("closing the page mid-drag drops it", async () => {
    const { sent, view } = setup(["favorite", "width"]);
    start(0);
    pointer("pointermove", 60);
    view.unmount();
    pointer("pointerup", 60);
    await act(async () => {});
    expect(sent).toEqual([]);
  });

  it("phones have arrows only", () => {
    stubLayoutTier("phone");
    setup();
    expect(grips()).toHaveLength(0);
    expect(button("Move Favorite down")).toBeEnabled();
  });
});

describe("saving", () => {
  it("quick changes are sent in order, and an earlier answer doesn't undo a later one", async () => {
    const { sent, held, server, cached } = setup();
    server.hold = true;
    await press(box("Export"));
    await press(box("Present"));
    await waitFor(() => expect(held).toHaveLength(1));
    expect(sent).toHaveLength(1);
    await act(async () => held[0]!());
    await waitFor(() => expect(held).toHaveLength(2));
    expect(cached()).toEqual(["favorite", "width", "export", "present"]);
    await act(async () => held[1]!());
    expect(sent).toEqual([["favorite", "width", "export"], ["favorite", "width", "export", "present"]]);
    expect(cached()).toEqual(["favorite", "width", "export", "present"]);
  });

  it("a failed save says so and goes back to what was last saved, also when the account can't be read again", async () => {
    const { held, server, cached } = setup();
    server.meDown = true;
    server.hold = true;
    await press(box("Export"));
    await press(box("Present"));
    await waitFor(() => expect(held).toHaveLength(1));
    await act(async () => held[0]!());
    await waitFor(() => expect(held).toHaveLength(2));
    await act(async () => held[1]!(json(500, { error: { code: "internal", message: "x" } })));
    expect(await screen.findByText("Something went wrong. Please try again.")).toBeInTheDocument();
    await waitFor(() => expect(cached()).toEqual(["favorite", "width", "export"]));
    expect(names(HEADER)).toEqual(["Favorite", "Width", "Export"]);
  });
});
