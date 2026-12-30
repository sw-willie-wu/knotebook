import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ChatStatusDto, ChatWritingDto, UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { chatKeys } from "@/api/ai-chat-status";
import { SESSION_QUERY_KEY } from "@/auth/useSession";
import { displayedLabel } from "@/test/ui-select";
import { SettingsChatSection } from "./SettingsChatSection";

const ME: UserDto = {
  id: "u-alice",
  email: "alice@example.com",
  handle: "alice",
  displayName: "Alice",
  isAdmin: false,
  mustChangePassword: false,
  hasPassword: true,
  autoVersions: true,
  noteHeaderButtons: ["favorite", "width"],
  avatar: null,
};
const ON: ChatStatusDto = { enabled: true, available: true, questionMaxChars: 4000, answeringMax: 3 };
const LABEL = "New conversations look only in their references";
const FAILED = "Couldn't save this setting. Try again.";
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

let answers: {
  status: () => Response | Promise<Response>;
  save: (value: boolean) => Response | Promise<Response>;
  saveWriting: (body: Record<string, unknown>) => Response | Promise<Response>;
};
let saves: { url: string; method: string; body: unknown }[];

beforeEach(async () => {
  await i18n.changeLanguage("en");
  saves = [];
  answers = {
    status: () => json(ON),
    save: (value) => json({ referencesOnlyByDefault: value }),
    saveWriting: () => json({ error: { code: "internal", message: "unexpected" } }, 500),
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/auth/me") return json(ME);
      if (url === "/api/ai/chat/status") return answers.status();
      const body = JSON.parse(String(init?.body)) as Record<string, unknown>;
      saves.push({ url, method: init?.method ?? "GET", body });
      if ("references_only_by_default" in body) return answers.save(body.references_only_by_default as boolean);
      return answers.saveWriting(body);
    }),
  );
});
afterEach(() => vi.unstubAllGlobals());

const cached = (queryClient: QueryClient) => queryClient.getQueryData<ChatStatusDto>(chatKeys.status(ME.id));
const toggle = () => screen.findByRole("switch", { name: LABEL });

function setup() {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  queryClient.setQueryData(SESSION_QUERY_KEY, ME);
  render(
    <QueryClientProvider client={queryClient}>
      <SettingsChatSection />
    </QueryClientProvider>,
  );
  return queryClient;
}

describe("SettingsChatSection", () => {
  it("off by default; turned on it is saved, and the cached chat status has it without another read", async () => {
    let read = 0;
    answers.status = () => (read++, json(ON));
    const queryClient = setup();
    expect(screen.getByRole("heading", { level: 1, name: "Chat" })).toBeInTheDocument();
    const box = await toggle();
    expect(box).not.toBeChecked();
    expect(box).toHaveAccessibleDescription(/Conversations you already have aren't changed/);
    fireEvent.click(box);
    await waitFor(() => expect(cached(queryClient)).toEqual({ ...ON, referencesOnlyByDefault: true }));
    expect(saves).toEqual([{ url: "/api/ai/chat/preferences", method: "PATCH", body: { references_only_by_default: true } }]);
    await waitFor(() => expect(box).toBeEnabled());
    expect(box).toBeChecked();
    expect(read).toBe(1);
  });

  it("turned off, the cached status drops the field, as the server does", async () => {
    answers.status = () => json({ ...ON, referencesOnlyByDefault: true });
    const queryClient = setup();
    const box = await toggle();
    expect(box).toBeChecked();
    fireEvent.click(box);
    await waitFor(() => expect(cached(queryClient)).toEqual(ON));
    expect(cached(queryClient)).not.toHaveProperty("referencesOnlyByDefault");
    expect(saves[0]!.body).toEqual({ references_only_by_default: false });
  });

  it("while saving it shows the new value and is disabled; a failure puts it back with an error, which the next try clears", async () => {
    let finish!: (r: Response) => void;
    answers.save = () => new Promise((resolve) => (finish = resolve));
    const queryClient = setup();
    const box = await toggle();
    fireEvent.click(box);
    await waitFor(() => expect(box).toBeDisabled());
    expect(box).toBeChecked();
    await waitFor(() => expect(saves).toHaveLength(1));
    await act(async () => finish(json({ error: { code: "internal", message: "boom" } }, 500)));
    expect(await screen.findByRole("alert")).toHaveTextContent(FAILED);
    expect(box).toBeEnabled();
    expect(box).not.toBeChecked();
    expect(cached(queryClient)).toEqual(ON);
    fireEvent.click(box);
    await waitFor(() => expect(screen.queryByRole("alert")).toBeNull());
    await waitFor(() => expect(saves).toHaveLength(2));
    await act(async () => finish(json({ referencesOnlyByDefault: true })));
    await waitFor(() => expect(box).toBeEnabled());
    expect(box).toBeChecked();
  });

  it("a status read under way since before the save doesn't bring the old value back", async () => {
    const late: ((r: Response) => void)[] = [];
    answers.status = () => new Promise((resolve) => late.push(resolve));
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(SESSION_QUERY_KEY, ME);
    queryClient.setQueryData(chatKeys.status(ME.id), ON);
    render(
      <QueryClientProvider client={queryClient}>
        <SettingsChatSection />
      </QueryClientProvider>,
    );
    const box = await toggle();
    await waitFor(() => expect(late).toHaveLength(1));
    fireEvent.click(box);
    await waitFor(() => expect(box).toBeEnabled());
    await act(async () => late[0]!(json(ON)));
    expect(cached(queryClient)).toEqual({ ...ON, referencesOnlyByDefault: true });
    expect(box).toBeChecked();
  });

  it("chat off: says so and offers no switch", async () => {
    answers.status = () => json({ ...ON, enabled: false, available: false });
    setup();
    expect(await screen.findByText("AI chat isn't turned on for this site.")).toBeInTheDocument();
    expect(screen.queryByRole("switch")).toBeNull();
  });

  it("the status can't be read: an error with a retry", async () => {
    answers.status = () => json({ error: { code: "internal", message: "boom" } }, 500);
    setup();
    await screen.findByRole("alert");
    answers.status = () => json(ON);
    fireEvent.click(screen.getByRole("button", { name: i18n.t("app.retry") }));
    expect(await toggle()).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("in Traditional Chinese", async () => {
    await i18n.changeLanguage("zh-TW");
    setup();
    expect(await screen.findByRole("switch", { name: "新對話預設只查參考資料" })).toBeInTheDocument();
    expect(screen.getByText("你的新對話怎麼開始。")).toBeInTheDocument();
    expect(
      screen.getByText("打開後，新對話只查你加進參考資料的筆記與檔案。已有的對話不受影響；每條對話都可以用輸入框裡的按鈕切換。"),
    ).toBeInTheDocument();
  });
});
describe("SettingsChatSection: how AI writes notes", () => {
  const WRITING: ChatWritingDto = { mode: "ask", newOwnNote: "auto", newGroupNote: "ask", editOwnNote: "ask", editSharedNote: "ask", groupsAutomatic: true };
  const withWriting = (writing: Partial<ChatWritingDto> = {}): ChatStatusDto => ({ ...ON, writing: { ...WRITING, ...writing } });
  const radio = (name: string) => screen.findByRole("radio", { name });
  const caution = () => screen.queryByText(i18n.t("settings.chat.writing.caution"));
  const locked = () => screen.queryByText(i18n.t("settings.chat.writing.locked"));
  const groupChoice = () => screen.getByRole("combobox", { name: "New notes in a group" });

  it("an older server that sends no writing fields shows the settings as before", async () => {
    setup();
    await toggle();
    expect(screen.queryByRole("radio")).toBeNull();
    expect(screen.queryByText("How AI writes notes")).toBeNull();
  });

  it("shows the three modes with their hints, the stored one chosen", async () => {
    answers.status = () => json(withWriting({ mode: "auto" }));
    setup();
    expect(await radio("Automatic")).toBeChecked();
    expect(await radio("Ask")).not.toBeChecked();
    expect(await radio("Custom")).not.toBeChecked();
    expect(screen.getByRole("radio", { name: "Ask" })).toHaveAccessibleDescription("You see everything first; it's written when you say so.");
    expect(screen.getByRole("radio", { name: "Custom" })).toHaveAccessibleDescription("Choose for each of the four below.");
    expect(screen.getByRole("radio", { name: "Automatic" })).toHaveAccessibleDescription(
      "Writes at once, including group notes and notes shared with you; asks first when it isn't sure which note or group you mean.",
    );
    expect(screen.queryByRole("combobox")).toBeNull();
  });

  it("choosing a mode sends write_mode only and the cache takes the answer's writing", async () => {
    answers.saveWriting = () => json({ referencesOnlyByDefault: false, writing: { ...WRITING, mode: "auto" } });
    answers.status = () => json(withWriting());
    const queryClient = setup();
    fireEvent.click(await radio("Automatic"));
    await waitFor(() => expect(saves).toEqual([{ url: "/api/ai/chat/preferences", method: "PATCH", body: { write_mode: "auto" } }]));
    await waitFor(() => expect(cached(queryClient)?.writing?.mode).toBe("auto"));
    expect(cached(queryClient)).not.toHaveProperty("referencesOnlyByDefault");
    expect(await radio("Automatic")).toBeChecked();
  });

  it("while a mode is saved the choices keep the focus and stay usable; the next save waits for the one before", async () => {
    const finish: Array<() => void> = [];
    answers.saveWriting = () =>
      new Promise((resolve) => {
        const mode = saves.at(-1)!.body as { write_mode: "auto" | "custom" };
        finish.push(() => resolve(json({ referencesOnlyByDefault: false, writing: { ...WRITING, mode: mode.write_mode } })));
      });
    answers.status = () => json(withWriting());
    setup();
    const automatic = await radio("Automatic");
    automatic.focus();
    fireEvent.click(automatic);
    await waitFor(() => expect(finish).toHaveLength(1));
    expect(automatic).toBeEnabled();
    expect(automatic).toHaveFocus();
    fireEvent.click(await radio("Custom"));
    await waitFor(async () => expect(await radio("Custom")).toBeChecked());
    expect(saves).toHaveLength(1);
    await act(async () => finish[0]!());
    await waitFor(() => expect(saves.map((s) => s.body)).toEqual([{ write_mode: "auto" }, { write_mode: "custom" }]));
    expect(await radio("Custom")).toBeChecked();
    await act(async () => finish[1]!());
    expect(await radio("Custom")).toBeChecked();
  });

  // jsdom doesn't move between radios: this is what a browser does with the key, which skips disabled ones and does nothing without the focus on one.
  function pressArrowDown() {
    const at = document.activeElement;
    if (!(at instanceof HTMLInputElement) || at.type !== "radio" || at.disabled) return;
    const group = screen.getAllByRole<HTMLInputElement>("radio").filter((r) => r.name === at.name && !r.disabled);
    const next = group[(group.indexOf(at) + 1) % group.length]!;
    next.focus();
    fireEvent.click(next);
  }

  it("two arrow presses from Ask end on Custom with the focus there, saved one after the other", async () => {
    const finish: Array<() => void> = [];
    answers.saveWriting = (body) =>
      new Promise((resolve) => {
        finish.push(() => resolve(json({ referencesOnlyByDefault: false, writing: { ...WRITING, mode: body.write_mode } })));
      });
    answers.status = () => json(withWriting());
    const queryClient = setup();
    (await radio("Ask")).focus();
    pressArrowDown();
    await waitFor(() => expect(saves).toHaveLength(1));
    pressArrowDown();
    const custom = await radio("Custom");
    await waitFor(() => expect(custom).toBeChecked());
    expect(custom).toHaveFocus();
    expect(saves.map((s) => s.body)).toEqual([{ write_mode: "auto" }]);
    await act(async () => finish[0]!());
    await waitFor(() => expect(saves.map((s) => s.body)).toEqual([{ write_mode: "auto" }, { write_mode: "custom" }]));
    expect(custom).toBeChecked();
    await act(async () => finish[1]!());
    await waitFor(() => expect(cached(queryClient)?.writing?.mode).toBe("custom"));
    expect(custom).toBeChecked();
    expect(custom).toHaveFocus();
  });

  it("a failed save puts the old mode back with an error", async () => {
    answers.status = () => json(withWriting());
    setup();
    fireEvent.click(await radio("Automatic"));
    expect(await screen.findByRole("alert")).toHaveTextContent(FAILED);
    expect(await radio("Ask")).toBeChecked();
  });

  it("the caution shows for Automatic only while the site allows group writes; the hint says what stays asked", async () => {
    answers.status = () => json(withWriting({ mode: "auto" }));
    setup();
    await radio("Automatic");
    expect(caution()).toBeInTheDocument();
  });

  it("Automatic with the site switch off: no caution, and the hint says group notes still ask", async () => {
    answers.status = () => json(withWriting({ mode: "auto", groupsAutomatic: false }));
    setup();
    expect(await radio("Automatic")).toHaveAccessibleDescription("Writes your own notes at once; group notes and notes shared with you still ask first.");
    expect(caution()).toBeNull();
  });

  it("Ask shows no caution", async () => {
    answers.status = () => json(withWriting());
    setup();
    await radio("Ask");
    expect(caution()).toBeNull();
  });

  it("Custom shows its choices; the caution waits for a group or shared one to be Automatic", async () => {
    answers.status = () => json(withWriting({ mode: "custom" }));
    setup();
    await radio("Custom");
    expect(displayedLabel(screen.getByRole("combobox", { name: "New notes in My notes" }))).toBe("Automatic");
    expect(displayedLabel(groupChoice())).toBe("Ask");
    expect(caution()).toBeNull();
    expect(locked()).toBeNull();
  });

  it("Custom with the group choice on Automatic shows the caution", async () => {
    answers.status = () => json(withWriting({ mode: "custom", newGroupNote: "auto" }));
    setup();
    await radio("Custom");
    expect(displayedLabel(groupChoice())).toBe("Automatic");
    expect(caution()).toBeInTheDocument();
  });

  it("choosing a custom value sends only that field", async () => {
    answers.status = () => json(withWriting({ mode: "custom" }));
    answers.saveWriting = () => json({ referencesOnlyByDefault: false, writing: { ...WRITING, mode: "custom", newGroupNote: "auto" } });
    setup();
    await radio("Custom");
    fireEvent.click(groupChoice());
    fireEvent.click(await screen.findByRole("option", { name: "Automatic" }));
    await waitFor(() => expect(saves).toEqual([{ url: "/api/ai/chat/preferences", method: "PATCH", body: { new_group_note: "auto" } }]));
    await waitFor(() => expect(displayedLabel(groupChoice())).toBe("Automatic"));
  });

  it("while a custom value is saved both choices stay usable and the focus stays", async () => {
    answers.status = () => json(withWriting({ mode: "custom" }));
    answers.saveWriting = () => new Promise(() => {});
    setup();
    await radio("Custom");
    fireEvent.click(groupChoice());
    fireEvent.click(await screen.findByRole("option", { name: "Automatic" }));
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(displayedLabel(groupChoice())).toBe("Automatic");
    expect(groupChoice()).toBeEnabled();
    expect(groupChoice()).toHaveFocus();
    expect(screen.getByRole("combobox", { name: "New notes in My notes" })).toBeEnabled();
  });

  describe("several changes before the first is saved", () => {
    const ownChoice = () => screen.getByRole("combobox", { name: "New notes in My notes" });
    const boom = () => json({ error: { code: "internal", message: "boom" } }, 500);
    const choose = async (box: HTMLElement, name: string) => {
      fireEvent.click(box);
      fireEvent.click(await screen.findByRole("option", { name }));
      await waitFor(() => expect(displayedLabel(box)).toBe(name));
    };
    let finish: Array<(ok: boolean) => Promise<void>>;
    let queryClient: QueryClient;

    beforeEach(async () => {
      let stored: ChatWritingDto = { ...WRITING, mode: "custom", newOwnNote: "auto", newGroupNote: "auto" };
      finish = [];
      answers.status = () => json({ ...ON, writing: stored });
      answers.saveWriting = (body) =>
        new Promise((resolve) => {
          finish.push((ok) =>
            act(async () => {
              if (!ok) return resolve(boom());
              const own = body.new_own_note as ChatWritingDto["newOwnNote"] | undefined;
              const group = body.new_group_note as ChatWritingDto["newGroupNote"] | undefined;
              stored = { ...stored, newOwnNote: own ?? stored.newOwnNote, newGroupNote: group ?? stored.newGroupNote };
              resolve(json({ referencesOnlyByDefault: false, writing: stored }));
            }),
          );
        });
      queryClient = setup();
      await radio("Custom");
    });
    const settled = () => waitFor(() => expect(queryClient.isMutating()).toBe(0));

    it("two fields: both show at once and are sent, one after the other", async () => {
      await choose(ownChoice(), "Ask");
      await choose(groupChoice(), "Ask");
      expect(displayedLabel(ownChoice())).toBe("Ask");
      expect(saves.map((s) => s.body)).toEqual([{ new_own_note: "ask" }]);
      await finish[0]!(true);
      await waitFor(() => expect(saves.map((s) => s.body)).toEqual([{ new_own_note: "ask" }, { new_group_note: "ask" }]));
      expect(displayedLabel(ownChoice())).toBe("Ask");
      expect(displayedLabel(groupChoice())).toBe("Ask");
      await finish[1]!(true);
      await settled();
      expect(cached(queryClient)?.writing).toMatchObject({ newOwnNote: "ask", newGroupNote: "ask" });
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it("the first fails: its field goes back with an error, which the second's save doesn't clear; the next try does", async () => {
      await choose(groupChoice(), "Ask");
      await choose(ownChoice(), "Ask");
      await finish[0]!(false);
      expect(await screen.findByRole("alert")).toHaveTextContent(FAILED);
      expect(displayedLabel(groupChoice())).toBe("Automatic");
      expect(displayedLabel(ownChoice())).toBe("Ask");
      await waitFor(() => expect(finish).toHaveLength(2));
      await finish[1]!(true);
      await settled();
      expect(displayedLabel(ownChoice())).toBe("Ask");
      expect(displayedLabel(groupChoice())).toBe("Automatic");
      expect(screen.getByRole("alert")).toHaveTextContent(FAILED);

      await choose(groupChoice(), "Ask");
      expect(screen.queryByRole("alert")).toBeNull();
      await waitFor(() => expect(finish).toHaveLength(3));
      await finish[2]!(true);
      await settled();
      expect(displayedLabel(groupChoice())).toBe("Ask");
      expect(screen.queryByRole("alert")).toBeNull();
    });

    it.each([
      ["works", true],
      ["fails", false],
    ])("the same field twice: the last one wins, also when the first %s", async (_name, ok) => {
      await choose(groupChoice(), "Ask");
      await choose(groupChoice(), "Automatic");
      await choose(groupChoice(), "Ask");
      for (const [i, works] of [ok, true, true].entries()) {
        await waitFor(() => expect(finish).toHaveLength(i + 1));
        await finish[i]!(works);
        expect(displayedLabel(groupChoice())).toBe("Ask");
        expect(screen.queryByRole("alert")).toBeNull();
      }
      await settled();
      expect(saves.map((s) => s.body)).toEqual([{ new_group_note: "ask" }, { new_group_note: "auto" }, { new_group_note: "ask" }]);
      expect(cached(queryClient)?.writing?.newGroupNote).toBe("ask");
      expect(displayedLabel(groupChoice())).toBe("Ask");
    });

    it("the same field twice and the last one fails: what the first saved is shown, with an error", async () => {
      await choose(groupChoice(), "Ask");
      await choose(groupChoice(), "Automatic");
      await finish[0]!(true);
      await waitFor(() => expect(finish).toHaveLength(2));
      await finish[1]!(false);
      expect(await screen.findByRole("alert")).toHaveTextContent(FAILED);
      expect(displayedLabel(groupChoice())).toBe("Ask");
    });

    it("a second field that fails too is a new alert, so it is read out; a later save leaves the alert alone", async () => {
      await choose(groupChoice(), "Ask");
      await finish[0]!(false);
      const first = await screen.findByRole("alert");
      await choose(ownChoice(), "Ask");
      expect(screen.getByRole("alert")).toBe(first);
      await waitFor(() => expect(finish).toHaveLength(2));
      await finish[1]!(false);
      await settled();
      expect(displayedLabel(ownChoice())).toBe("Automatic");
      const second = screen.getByRole("alert");
      expect(second).not.toBe(first);
      await choose(ownChoice(), "Ask");
      await waitFor(() => expect(finish).toHaveLength(3));
      await finish[2]!(true);
      await settled();
      expect(screen.getByRole("alert")).toBe(second);
    });

    it("the answer to a save gets lost: the choice shows what the server stored", async () => {
      answers.saveWriting = () => {
        answers.status = () => json({ ...ON, writing: { ...WRITING, mode: "custom", newOwnNote: "auto", newGroupNote: "ask" } });
        return Promise.reject(new TypeError("Failed to fetch"));
      };
      await choose(groupChoice(), "Ask");
      expect(await screen.findByRole("alert")).toHaveTextContent(FAILED);
      await waitFor(() => expect(cached(queryClient)?.writing?.newGroupNote).toBe("ask"));
      expect(displayedLabel(groupChoice())).toBe("Ask");
    });

    it("a waiting save isn't sent once someone else signed in", async () => {
      await choose(groupChoice(), "Ask");
      await choose(ownChoice(), "Ask");
      act(() => void queryClient.setQueryData(SESSION_QUERY_KEY, { ...ME, id: "u-bob" }));
      await finish[0]!(true);
      await settled();
      expect(saves.map((s) => s.body)).toEqual([{ new_group_note: "ask" }]);
    });
  });

  const ROWS = [
    ["New notes in My notes", "new_own_note", "newOwnNote"],
    ["Changes to your own notes", "edit_own_note", "editOwnNote"],
    ["New notes in a group", "new_group_note", "newGroupNote"],
    ["Changes to group notes or notes shared with you", "edit_shared_note", "editSharedNote"],
  ] as const;
  const row = (name: string) => screen.getByRole("combobox", { name });

  it("Custom lists the four choices in order, each showing what is stored", async () => {
    answers.status = () => json(withWriting({ mode: "custom", newOwnNote: "auto", editOwnNote: "ask", newGroupNote: "auto", editSharedNote: "ask" }));
    setup();
    await radio("Custom");
    const boxes = screen.getAllByRole("combobox");
    expect(boxes).toEqual(ROWS.map(([name]) => row(name)));
    expect(boxes.map(displayedLabel)).toEqual(["Automatic", "Ask", "Automatic", "Ask"]);
  });

  it.each(ROWS)("%s: choosing sends only %s", async (name, sent, field) => {
    const before: ChatWritingDto = { ...WRITING, mode: "custom", newOwnNote: "ask" };
    answers.status = () => json({ ...ON, writing: before });
    answers.saveWriting = () => json({ referencesOnlyByDefault: false, writing: { ...before, [field]: "auto" } });
    const queryClient = setup();
    await radio("Custom");
    fireEvent.click(row(name));
    fireEvent.click(await screen.findByRole("option", { name: "Automatic" }));
    await waitFor(() => expect(saves.map((s) => s.body)).toEqual([{ [sent]: "auto" }]));
    await waitFor(() => expect(cached(queryClient)?.writing?.[field]).toBe("auto"));
    expect(displayedLabel(row(name))).toBe("Automatic");
  });

  it.each(ROWS)("%s: a failed save puts the stored choice back with an error", async (name) => {
    answers.status = () => json(withWriting({ mode: "custom", newOwnNote: "ask" }));
    let finish!: (r: Response) => void;
    answers.saveWriting = () => new Promise((resolve) => (finish = resolve));
    setup();
    await radio("Custom");
    fireEvent.click(row(name));
    fireEvent.click(await screen.findByRole("option", { name: "Automatic" }));
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(displayedLabel(row(name))).toBe("Automatic");
    await act(async () => finish(json({ error: { code: "internal", message: "boom" } }, 500)));
    expect(await screen.findByRole("alert")).toHaveTextContent(FAILED);
    expect(displayedLabel(row(name))).toBe("Ask");
  });

  it("Custom with changes to shared notes on Automatic shows the caution", async () => {
    answers.status = () => json(withWriting({ mode: "custom", editSharedNote: "auto" }));
    setup();
    await radio("Custom");
    expect(caution()).toBeInTheDocument();
  });

  it("Custom with only your own notes on Automatic shows no caution", async () => {
    answers.status = () => json(withWriting({ mode: "custom", newOwnNote: "auto", editOwnNote: "auto" }));
    setup();
    await radio("Custom");
    expect(caution()).toBeNull();
  });

  it("site switch off: both group choices are shown as Ask, disabled, with the reason, and the stored choices are not sent", async () => {
    answers.status = () => json(withWriting({ mode: "custom", newGroupNote: "auto", editSharedNote: "auto", groupsAutomatic: false }));
    setup();
    await radio("Custom");
    for (const name of ["New notes in a group", "Changes to group notes or notes shared with you"]) {
      expect(row(name)).toBeDisabled();
      expect(displayedLabel(row(name))).toBe("Ask");
    }
    expect(row("Changes to your own notes")).toBeEnabled();
    expect(locked()).toBeInTheDocument();
    expect(caution()).toBeNull();
    expect(screen.getByRole("combobox", { name: "New notes in My notes" })).toBeEnabled();
    expect(saves).toEqual([]);
  });

  it("switching to another mode with the site off sends no group choice", async () => {
    answers.status = () => json(withWriting({ mode: "custom", newGroupNote: "auto", editSharedNote: "auto", groupsAutomatic: false }));
    answers.saveWriting = (body) =>
      json({ referencesOnlyByDefault: false, writing: { ...WRITING, newGroupNote: "auto", groupsAutomatic: false, mode: body.write_mode } });
    setup();
    fireEvent.click(await radio("Ask"));
    await waitFor(() => expect(saves).toHaveLength(1));
    expect(saves.map((s) => s.body)).toEqual([{ write_mode: "ask" }]);
  });

  it("in Traditional Chinese", async () => {
    await i18n.changeLanguage("zh-TW");
    answers.status = () => json(withWriting({ mode: "custom" }));
    setup();
    expect(await screen.findByRole("radio", { name: "詢問" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "自動" })).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "自訂" })).toBeChecked();
    expect(screen.getByText("AI 怎麼寫筆記")).toBeInTheDocument();
    expect(screen.getAllByRole("combobox")).toEqual(
      ["在「我的筆記」建立新筆記", "修改自己的筆記", "在群組建立新筆記", "修改群組或別人分享的筆記"].map((name) => screen.getByRole("combobox", { name })),
    );
  });
});
