import { fireEvent, screen, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatEditReason, ChatEditState, ChatNoteEditsDto, EditSuggestionDto } from "@knotebook/shared";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import { ANCHOR_FLASH_ATTR } from "@/hooks/useBlockAnchor";
import { BlockAnchorContext } from "@/hooks/block-anchor-context";
import { ChatEditsCard } from "./ChatEditsCard";
import { CID, fakeServer, press, refused, renderInChat, sent, settle, type FakeServer } from "./notes/notes-test-host";

const NOTE_A = "a2222222-2222-4222-8222-222222222222";
const NOTE_B = "b2222222-2222-4222-8222-222222222222";

const place = (id: string, state: ChatEditState, o: Partial<ChatNoteEditsDto["places"][number]> = {}) => ({
  id,
  state,
  blockId: `block-${id}`,
  canRevert: state === "applied",
  ...o,
});

function edits(places: ChatNoteEditsDto["places"], o: Partial<ChatNoteEditsDto> = {}, note: Partial<NonNullable<ChatNoteEditsDto["note"]>> = {}): ChatNoteEditsDto {
  return {
    note: { id: NOTE_A, title: "Weekly meeting", path: "/n/alice/weekly", groupName: null, own: true, canEdit: true, ...note },
    automatic: false,
    leftOut: 0,
    places,
    ...o,
  };
}
const second = (places: ChatNoteEditsDto["places"], o: Partial<ChatNoteEditsDto> = {}) =>
  edits(places, o, { id: NOTE_B, title: "Home page talk", groupName: "Home project", own: false });

const suggestion = (id: string, stale: boolean): EditSuggestionDto => ({ id, kind: "rewrite", baseIds: ["x"], prevId: null, nextId: null, blocks: [], leftOut: 0, stale });
const listKey = (noteId: string) => `GET /api/notes/${noteId}/edit-suggestions`;
const APPLY = "POST /api/ai/edit-suggestions/apply";
const REVERT = "POST /api/ai/edit-suggestions/revert";

let server: FakeServer;
beforeEach(async () => {
  await i18n.changeLanguage("en");
  server = fakeServer();
  server.on[listKey(NOTE_A)] = () => ({ body: { suggestions: [] } });
});
afterEach(() => vi.unstubAllGlobals());

const card = (list: ChatNoteEditsDto[], fresh?: ChatNoteEditsDto[]) => renderInChat(<ChatEditsCard edits={list} fresh={fresh} />);
const button = (name: string) => screen.queryByRole("button", { name });
const jump = () => screen.queryByRole("link", { name: "Go to the change" });

describe("an answer without text", () => {
  const silent = (list: ChatNoteEditsDto[]) => renderInChat(<ChatEditsCard edits={list} withoutText />);
  const at = (id: string, state: ChatEditState, section?: string) => place(id, state, section === undefined ? {} : { section });
  const says = (text: string) => screen.queryAllByText((_t, el) => el?.tagName === "P" && el.textContent === text).length;

  it.each<[string, ChatNoteEditsDto, string]>([
    ["waiting", edits([at("p1", "pending", "Goals"), at("p2", "pending", "Schedule")]), "Suggested 2 changes: Goals, Schedule"],
    ["applied later", edits([at("p1", "applied", "Goals")]), "Suggested 1 change: Goals"],
    ["written at once, each section once", edits([at("p1", "applied", "Goals"), at("p2", "applied", "Goals"), at("p3", "reverted", "")], { automatic: true }), "Changed 3 places: Goals, Beginning"],
    ["not all of it could be written", edits([at("p1", "applied", "Goals"), at("p2", "pending", "Goals")], { automatic: true }), "Suggested 2 changes: Goals"],
    ["a section that isn't known", edits([at("p1", "applied", "Goals"), at("p2", "applied")], { automatic: true }), "Changed 2 places"],
    ["none known", edits([at("p1", "pending")]), "Suggested 1 change"],
    ["more than five", edits(["A", "B", "C", "D", "E", "F"].map((s, i) => at(`p${i}`, "pending", s))), "Suggested 6 changes: A, B, C, D, E, …"],
  ])("one note, %s", async (_what, group, text) => {
    await silent([group]);
    expect(says(text)).toBe(1);
  });

  it("several notes: the rows have the number already, so only the sections are added", async () => {
    await silent([edits([at("p1", "applied", "Goals"), at("p2", "applied", "Schedule")]), second([at("p3", "pending")])]);
    expect(says("My notes · 2 changes · Goals, Schedule")).toBe(1);
    expect(says("Home project · 1 waiting for you")).toBe(1);
    expect(screen.queryByText(/Suggested|Changed \d+ place/)).toBeNull();
  });

  it("in Chinese", async () => {
    await i18n.changeLanguage("zh-TW");
    await silent([edits([at("p1", "applied", "目標"), at("p2", "applied", "")], { automatic: true })]);
    expect(says("改了 2 處：目標、開頭")).toBe(1);
  });

  it("with text the card says none of it", async () => {
    await card([edits([at("p1", "pending", "Goals")])]);
    expect(screen.queryByText(/Suggested|Goals/)).toBeNull();
  });
});

describe("one note", () => {
  it("waiting: says so and links to the change", async () => {
    await card([edits([place("p1", "pending")])]);
    expect(screen.getByText("Waiting for you · only you can see it")).toBeInTheDocument();
    expect(jump()).toHaveAttribute("href", `/notes/${NOTE_A}#b-block-p1`);
    expect(button("Undo")).toBeNull();
    expect(button("Generate again")).toBeNull();
  });

  it.each([
    ["applied", false, "Applied"],
    ["applied", true, "Applied automatically"],
    ["dropped", false, "Not applied"],
    ["reverted", false, "Undone"],
  ] as const)("%s (automatic %s) reads “%s”", async (state, automatic, text) => {
    await card([edits([place("p1", state)], { automatic })]);
    expect(screen.getByText(text)).toBeInTheDocument();
    expect(button("Undo") !== null).toBe(state === "applied");
    expect(jump() !== null).toBe(state === "applied");
  });

  it("some applied and some waiting is not shown as applied", async () => {
    await card([edits([place("p1", "applied"), place("p2", "pending"), place("p3", "pending")])]);
    expect(screen.getByText("1 applied, 2 waiting")).toBeInTheDocument();
    expect(screen.queryByText("Applied")).toBeNull();
    expect(jump()).toHaveAttribute("href", `/notes/${NOTE_A}#b-block-p2`);
    expect(button("Undo")).not.toBeNull();
  });

  it("counts only the applied places when the rest were cancelled", async () => {
    await card([edits([place("p1", "applied"), place("p2", "dropped")], { automatic: true })]);
    expect(screen.getByText("1 change applied")).toBeInTheDocument();
  });

  it("shows no undo for a change that can no longer be undone", async () => {
    await card([edits([place("p1", "applied", { canRevert: false })])]);
    expect(button("Undo")).toBeNull();
  });

  it.each(["site_off", "not_named", "limit", "changed", "failed"] as const)("says why a place waits: %s", async (reason) => {
    await card([edits([place("p1", "pending")], { reason })]);
    expect(screen.getByText(i18n.t(`chat.edits.reason.${reason}`))).toBeInTheDocument();
  });

  it("an unknown reason and an unknown state draw nothing of their own", async () => {
    await card([edits([place("p1", "later" as ChatEditState)], { reason: "newer" as ChatEditReason })]);
    expect(screen.queryByText(/chat\.edits/)).toBeNull();
    expect(button("Undo")).toBeNull();
  });

  it("says how much was left out", async () => {
    await card([edits([place("p1", "pending")], { leftOut: 2 })]);
    expect(screen.getByText("2 outside images or media files were left out.")).toBeInTheDocument();
  });

  it("without edit access: the explanation, and no undo or generating again", async () => {
    server.on[listKey(NOTE_A)] = () => ({ body: { suggestions: [suggestion("p2", true)] } });
    await card([edits([place("p1", "applied"), place("p2", "pending")], {}, { canEdit: false })]);
    expect(screen.getByText("You can't edit this note now.")).toBeInTheDocument();
    expect(button("Undo")).toBeNull();
    expect(button("Generate again")).toBeNull();
    expect(sent(server, listKey(NOTE_A))).toHaveLength(0);
  });

  it("a note that can't be opened shows no title", async () => {
    await card([{ automatic: false, leftOut: 0, places: [place("p1", "pending", { blockId: null })] }]);
    expect(screen.getByText("A note you can't open now")).toBeInTheDocument();
    expect(screen.queryByRole("link")).toBeNull();
    // The one button is the test host's.
    expect(screen.getAllByRole("button")).toHaveLength(1);
  });

  it("names the note when it isn't the one beside the panel", async () => {
    await card([edits([place("p1", "pending")])]);
    expect(screen.getByRole("link", { name: "Weekly meeting" })).toHaveAttribute("href", `/notes/${NOTE_A}#b-block-p1`);
  });

  it("beside its own note: no title, and the link scrolls there without leaving", async () => {
    const requestAnchor = vi.fn();
    await renderInChat(
      <BlockAnchorContext.Provider value={{ currentNoteId: NOTE_A, requestAnchor, scrollToTop: () => {} }}>
        <ChatEditsCard edits={[edits([place("p1", "pending")])]} />
      </BlockAnchorContext.Provider>,
    );
    expect(screen.queryByRole("link", { name: "Weekly meeting" })).toBeNull();
    fireEvent.click(jump()!);
    expect(requestAnchor).toHaveBeenCalledWith("block-p1");
    expect(screen.getByTestId("where")).toHaveTextContent(`/chat/${CID}`);
  });

  it("elsewhere the link opens the note's page", async () => {
    await card([edits([place("p1", "pending")])]);
    fireEvent.click(jump()!);
    await settle();
    expect(screen.getByTestId("where")).toHaveTextContent(`/notes/${NOTE_A}`);
  });

  it("while the server is writing, the buttons are off", async () => {
    await card([edits([place("p1", "applied"), place("p2", "pending")], { applying: true, automatic: true })]);
    expect(screen.getByText("Writing the changes…")).toBeInTheDocument();
    expect(button("Undo")).toBeDisabled();
  });

  it("undoes the places that can be", async () => {
    server.on[REVERT] = () => ({ body: { results: [{ id: "p1", ok: true }] } });
    await card([edits([place("p1", "applied"), place("p2", "applied", { canRevert: false })])]);
    await press(button("Undo")!);
    expect(sent(server, REVERT)[0]!.body).toEqual({ ids: ["p1"] });
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("says when undoing was refused", async () => {
    server.on[REVERT] = () => ({ body: { results: [{ id: "p1", ok: false, code: "changed" }] } });
    await card([edits([place("p1", "applied")])]);
    await press(button("Undo")!);
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't undo: this part has changed since.");
  });

  it("keeps the focus on the card after undoing", async () => {
    server.on[REVERT] = () => ({ body: { results: [{ id: "p1", ok: true }] } });
    await card([edits([place("p1", "applied")])]);
    await press(button("Undo")!);
    expect(document.activeElement).not.toBe(document.body);
  });

  it("says when the request itself failed", async () => {
    server.on[REVERT] = () => refused(500, "internal");
    await card([edits([place("p1", "applied")])]);
    await press(button("Undo")!);
    expect(screen.getByRole("alert")).toHaveTextContent(i18n.t("errors.internal"));
  });

  it("says when undoing couldn't reach the server", async () => {
    server.on[REVERT] = () => Promise.reject(new TypeError("Failed to fetch"));
    await card([edits([place("p1", "applied")])]);
    await press(button("Undo")!);
    expect(screen.getByRole("alert")).toHaveTextContent("Couldn't reach the server to undo this. Try again.");
    expect(button("Undo")).toBeEnabled();
  });
});

describe("a passage changed since", () => {
  const stale = () => {
    server.on[listKey(NOTE_A)] = () => ({ body: { suggestions: [suggestion("p1", true)] } });
  };

  it("says so, with generating again instead of the link", async () => {
    stale();
    await card([edits([place("p1", "pending")])]);
    expect(screen.getByText("This part was changed later, so it can't be applied.")).toBeInTheDocument();
    expect(button("Generate again")).not.toBeNull();
    expect(jump()).toBeNull();
    expect(screen.queryByText("Waiting for you · only you can see it")).toBeNull();
  });

  it("keeps the link while another place can still be decided", async () => {
    stale();
    await card([edits([place("p1", "pending"), place("p2", "pending")])]);
    expect(button("Generate again")).not.toBeNull();
    expect(screen.getByText("Waiting for you · only you can see it")).toBeInTheDocument();
    expect(jump()).toHaveAttribute("href", `/notes/${NOTE_A}#b-block-p2`);
  });

  const regenerate = "POST /api/ai/edit-suggestions/p1/regenerate";
  const sse = (event: string, data: unknown) =>
    new Response(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`, { status: 200, headers: { "Content-Type": "text/event-stream" } });
  const answerRegenerate = (answer: (signal: AbortSignal) => Promise<Response>) => {
    const inner = globalThis.fetch;
    vi.stubGlobal("fetch", (input: RequestInfo | URL, init?: RequestInit) => {
      if (`${init?.method ?? "GET"} ${String(input)}` !== regenerate) return inner(input, init);
      server.requests.push({ key: regenerate, body: undefined });
      return answer(init!.signal!);
    });
  };

  it("generates again and rereads", async () => {
    stale();
    await card([edits([place("p1", "pending")])]);
    answerRegenerate(async () => {
      server.on[listKey(NOTE_A)] = () => ({ body: { suggestions: [suggestion("p1", false)] } });
      return sse("done", { suggestion: suggestion("p1", false) });
    });
    await press(button("Generate again")!);
    expect(sent(server, regenerate)).toHaveLength(1);
    expect(screen.getByText("Waiting for you · only you can see it")).toBeInTheDocument();
    expect(button("Generate again")).toBeNull();
  });

  it("can be stopped", async () => {
    stale();
    await card([edits([place("p1", "pending")])]);
    let aborted = false;
    answerRegenerate(
      (signal) =>
        new Promise((_, reject) =>
          signal.addEventListener("abort", () => {
            aborted = true;
            reject(new DOMException("aborted", "AbortError"));
          }),
        ),
    );
    await press(button("Generate again")!);
    expect(screen.getByText("Generating again…")).toBeInTheDocument();
    expect(document.activeElement).not.toBe(document.body);
    await press(button("Stop")!);
    expect(document.activeElement).not.toBe(document.body);
    expect(aborted).toBe(true);
    expect(screen.queryByRole("alert")).toBeNull();
    expect(button("Generate again")).not.toBeNull();
  });

  it("stops generating when the card leaves the screen", async () => {
    stale();
    const view = await card([edits([place("p1", "pending")])]);
    let signal: AbortSignal | undefined;
    answerRegenerate((s) => {
      signal = s;
      return new Promise(() => {});
    });
    await press(button("Generate again")!);
    expect(signal!.aborted).toBe(false);
    view.unmount();
    expect(signal!.aborted).toBe(true);
  });

  it.each([
    ["a refusal", "errors.internal", async () => new Response(JSON.stringify({ error: { code: "internal", message: "no" } }), { status: 500 })],
    ["a lost connection", "chat.edits.unreachable.regenerate", async () => Promise.reject(new TypeError("Failed to fetch"))],
  ])("says when generating again fails: %s", async (_, key, answer) => {
    stale();
    await card([edits([place("p1", "pending")])]);
    answerRegenerate(answer);
    await press(button("Generate again")!);
    expect(screen.getByRole("alert")).toHaveTextContent(i18n.t(key));
    expect(button("Generate again")).not.toBeNull();
  });

  it("goes no further after a place that failed", async () => {
    server.on[listKey(NOTE_A)] = () => ({ body: { suggestions: [suggestion("p1", true), suggestion("p2", true)] } });
    await card([edits([place("p1", "pending"), place("p2", "pending")])]);
    answerRegenerate(async () => new Response(JSON.stringify({ error: { code: "internal", message: "no" } }), { status: 500 }));
    await press(button("Generate again")!);
    expect(server.requests.filter((r) => r.key.includes("/regenerate"))).toHaveLength(1);
  });

  it("says when the passage is gone, and offers nothing more", async () => {
    stale();
    await card([edits([place("p1", "pending")])]);
    answerRegenerate(async () => new Response(JSON.stringify({ error: { code: "gone", message: "gone" } }), { status: 409 }));
    await press(button("Generate again")!);
    expect(screen.getByRole("alert")).toHaveTextContent("This part is no longer in the note. Ask again in the chat.");
    expect(button("Generate again")).toBeNull();
  });
});

describe("several notes", () => {
  it("automatic: one row per note, undone one by one or all at once", async () => {
    server.on[REVERT] = () => ({ body: { results: [] } });
    await card([edits([place("p1", "applied")], { automatic: true }), second([place("p2", "applied"), place("p3", "applied")], { automatic: true })]);
    expect(screen.getByText("Changed 2 notes")).toBeInTheDocument();
    const rows = screen.getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("My notes · 1 change");
    expect(rows[1]).toHaveTextContent("Home project · 2 changes");
    expect(within(rows[1]!).getByRole("link", { name: "Home page talk" })).toHaveAttribute("href", `/notes/${NOTE_B}#b-block-p2`);
    await press(within(rows[1]!).getByRole("button", { name: "Undo" }));
    expect(sent(server, REVERT)[0]!.body).toEqual({ ids: ["p2", "p3"] });
    server.on[REVERT] = (body) => ({ body: { results: (body as { ids: string[] }).ids.slice(0, 2).map((id) => ({ id, ok: true })) } });
    await press(button("Undo all")!);
    expect(sent(server, REVERT)[2]!.body).toEqual({ ids: ["p3"] });
    expect(sent(server, REVERT)[1]!.body).toEqual({ ids: ["p1", "p2", "p3"] });
  });

  it("undoing all, partly refused: the refused note says so", async () => {
    server.on[REVERT] = () => ({ body: { results: [{ id: "p1", ok: true }, { id: "p2", ok: false, code: "changed" }] } });
    await card([edits([place("p1", "applied")]), second([place("p2", "applied")])]);
    await press(button("Undo all")!);
    const rows = screen.getAllByRole("listitem");
    expect(within(rows[0]!).queryByRole("alert")).toBeNull();
    expect(within(rows[1]!).getByRole("alert")).toHaveTextContent("Couldn't undo: this part has changed since.");
  });

  it("asking: counts the notes that wait, and looks up no suggestions", async () => {
    await card([edits([place("p1", "pending")]), second([place("p2", "pending"), place("p3", "pending")])]);
    expect(screen.getByText("2 notes have changes waiting for you")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")[1]).toHaveTextContent("Home project · 2 waiting for you");
    expect(button("Undo all")).toBeNull();
    expect(server.requests.filter((r) => r.key.includes("edit-suggestions"))).toHaveLength(0);
  });

  it("one written and one waiting: both counted", async () => {
    await card([edits([place("p1", "applied")], { automatic: true }), second([place("p2", "pending")], { reason: "not_named" })]);
    expect(screen.getByText("Changed 1 note")).toBeInTheDocument();
    expect(screen.getByText("1 note has changes waiting for you")).toBeInTheDocument();
    expect(screen.getAllByRole("listitem")[1]).toHaveTextContent(i18n.t("chat.edits.reason.not_named"));
  });

  it("rows for notes that can't be opened or edited, and for undone ones", async () => {
    await card([
      { automatic: false, leftOut: 0, places: [place("p1", "pending", { blockId: null })] },
      edits([place("p2", "applied")], {}, { canEdit: false }),
      second([place("p3", "reverted")]),
    ]);
    const rows = screen.getAllByRole("listitem");
    expect(rows[0]).toHaveTextContent("A note you can't open now");
    expect(within(rows[0]!).queryByRole("link")).toBeNull();
    expect(rows[1]).toHaveTextContent("You can't edit this note now.");
    expect(within(rows[1]!).queryByRole("button")).toBeNull();
    expect(rows[2]).toHaveTextContent("Home project · Undone");
    expect(button("Undo all")).toBeNull();
  });

  it("while the server is writing: the heading says so and undoing all is off", async () => {
    await card([edits([place("p1", "applied")], { applying: true, automatic: true }), second([place("p2", "pending")], { automatic: true })]);
    expect(screen.getAllByText("Writing the changes…").length).toBeGreaterThan(0);
    expect(screen.queryByText("Changed 1 note")).toBeNull();
    expect(button("Undo all")).toBeDisabled();
  });

  it("sends no apply request from the chat", async () => {
    await card([edits([place("p1", "pending")]), second([place("p2", "pending")])]);
    expect(sent(server, APPLY)).toHaveLength(0);
  });
});

describe("marking what was just written", () => {
  const blocks = (...ids: string[]) =>
    ids.map((id) => {
      const el = document.createElement("div");
      el.className = "bn-block-outer";
      el.setAttribute("data-id", id);
      document.body.appendChild(el);
      return el;
    });
  const marked = () => [...document.querySelectorAll(`[${ANCHOR_FLASH_ATTR}]`)].map((el) => el.getAttribute(ANCHOR_FLASH_ATTR));
  const beside = (noteId: string | null, list: ChatNoteEditsDto[], fresh?: ChatNoteEditsDto[]) => (
    <BlockAnchorContext.Provider value={{ currentNoteId: noteId, requestAnchor: () => {}, scrollToTop: () => {} }}>
      <ChatEditsCard edits={list} fresh={fresh} />
    </BlockAnchorContext.Provider>
  );
  let added: HTMLElement[] = [];
  afterEach(() => {
    added.forEach((el) => el.remove());
    document.querySelectorAll(`[${ANCHOR_FLASH_ATTR}]`).forEach((el) => el.remove());
  });

  it("marks each applied place of the open note, once", async () => {
    added = blocks("block-p1", "block-p2", "block-p3");
    const list = [edits([place("p1", "applied"), place("p2", "applied"), place("p3", "pending")], { automatic: true })];
    const first = await renderInChat(beside(NOTE_A, list, list));
    expect(marked()).toEqual(["block-p1", "block-p2"]);
    first.unmount();
    document.querySelectorAll(`[${ANCHOR_FLASH_ATTR}]`).forEach((el) => el.remove());
    await renderInChat(beside(NOTE_A, list, list));
    expect(marked()).toEqual([]);
  });

  it("marks nothing when the card comes back long after the answer", async () => {
    const list = [edits([place("p1", "applied")])];
    const first = await renderInChat(beside(NOTE_B, list, list));
    first.unmount();
    added = blocks("block-p1");
    const later = Date.now() + 60_000;
    const clock = vi.spyOn(Date, "now").mockReturnValue(later);
    await renderInChat(beside(NOTE_A, list, list));
    clock.mockRestore();
    expect(marked()).toEqual([]);
  });

  it("waits for a block that arrives a moment later", async () => {
    const list = [edits([place("p1", "applied")])];
    await renderInChat(beside(NOTE_A, list, list));
    expect(marked()).toEqual([]);
    added = blocks("block-p1");
    await settle();
    expect(marked()).toEqual(["block-p1"]);
  });

  it("marks nothing for an answer read from the server", async () => {
    added = blocks("block-p1");
    await renderInChat(beside(NOTE_A, [edits([place("p1", "applied")])]));
    expect(marked()).toEqual([]);
  });

  it("marks nothing when another note is open", async () => {
    added = blocks("block-p1");
    const list = [edits([place("p1", "applied")])];
    await renderInChat(beside(NOTE_B, list, list));
    expect(marked()).toEqual([]);
  });
});
