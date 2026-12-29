import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { ChatNoteDto, ChatNoteReason, GroupDto } from "@knotebook/shared";
import { dismissAllToasts } from "@/components/ui/toast";
import "@/i18n/chat-strings";
import { stubLayoutTier } from "@/test/layout-tier";
import { adminRole, groupDto, memberRole } from "@/test/fixtures";
import { pressTrigger } from "@/test/menu-trigger";
import { useConversationQuery } from "../chat-api";
import { HOSTILE_INPUTS } from "../chat-hostile-inputs";
import { NoteCard } from "./NoteCard";
import { CID, created, draft, DRAFT, fakeServer, FOLDER, HOME_GROUP, MADE, pickPlace, press, refused, renderInChat, sent, settle, type FakeServer } from "./notes-test-host";

const CREATE = `POST /api/ai/chat/notes/${DRAFT}/create`;
const PATCH = `PATCH /api/ai/chat/notes/${DRAFT}`;
const READ = `GET /api/ai/chat/conversations/${CID}`;
const RESOURCE_ELEMENTS = "img, video, audio, source, iframe, object, embed, link, picture, track, script, style, image";

function Card() {
  const note = useConversationQuery("alice", CID).data?.messages[1]?.note;
  return note === undefined ? null : <NoteCard note={note} conversationId={CID} />;
}

let server: FakeServer;
async function show(note: ChatNoteDto, groups?: GroupDto[]) {
  server = fakeServer(note);
  if (groups !== undefined) server.groups = groups;
  const view = await renderInChat(<Card />);
  server.requests.length = 0;
  return view;
}
/** The server makes the note, as the next read of the conversation shows. */
function makes(note: ChatNoteDto = created()) {
  server.on[CREATE] = (body) => {
    server.note = note;
    return { body: { note: { id: MADE, title: (body as { title: string }).title, path: "/n/alice/last-week" }, leftOut: note.leftOut } };
  };
}

const button = (name: string | RegExp) => screen.getByRole("button", { name });
const title = () => screen.getByLabelText<HTMLInputElement>("Title");
const type = (text: string) => fireEvent.change(title(), { target: { value: text } });

beforeEach(() => dismissAllToasts());
afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

describe("a draft", () => {
  it("shows its title, My notes, the start of the text and what it was made from", async () => {
    await show(draft());
    expect(screen.getByText("Note draft")).toBeInTheDocument();
    expect(screen.getByText("Not created yet")).toBeInTheDocument();
    expect(title()).toHaveValue("Last week");
    expect(button("Location My notes")).toBeEnabled();
    expect(screen.getByText("Decided")).toBeInTheDocument();
    expect(screen.getByText(/^Made from/)).toHaveTextContent("Made from Monday meeting, Home page talk");
    expect(screen.getByRole("link", { name: "Monday meeting" })).toBeInTheDocument();
    expect(screen.queryByText(/member/)).not.toBeInTheDocument();
    expect(screen.queryByText(/outside/)).not.toBeInTheDocument();
  });

  it("says how much was left out, and how many sources can't be opened", async () => {
    await show(draft({ leftOut: 2, unavailableSources: 1 }));
    expect(screen.getByText("2 outside images or media files were left out.")).toBeInTheDocument();
    expect(screen.getByText("1 more note you can't open now")).toBeInTheDocument();
  });

  it("says how much of each file was read, before and after it's created", async () => {
    const files: ChatNoteDto["files"] = [
      { fileName: "wells.pdf", unit: "page", parts: 240, read: 5 },
      { fileName: "talk.pptx", unit: "slide", parts: 1, read: 0, partly: 1 },
      { fileName: "costs.xlsx", unit: "sheet", parts: 9, read: 3, partly: 2, noText: 1, cut: true },
      { fileName: "log.docx", unit: "section", parts: 4, read: 2 },
    ];
    const lines = [
      "wells.pdf: read 5 of 240 pages",
      "talk.pptx: read 0 of 1 slide; 1 more begun but not finished",
      "costs.xlsx: read 3 of 9 sheets; 2 more begun but not finished; no text could be recognized in 1; this site has the text of only the beginning of the file",
      "log.docx: read 2 of 4 sections",
    ];
    const shown = () => screen.getAllByText(/: read/).map((p) => p.textContent);
    await show(draft({ sources: [], files }));
    expect(shown()).toEqual(lines);
    makes();
    server.on[READ] = () => refused(500, "internal");
    await press(button("Create note"));
    expect(screen.getByText(/^Created/)).toBeInTheDocument();
    expect(shown()).toEqual(lines);
  });

  it("says nothing about files when there is nothing to say", async () => {
    await show(draft());
    expect(screen.queryByText(/: read/)).not.toBeInTheDocument();
  });

  it.each<[ChatNoteReason, RegExp]>([
    ["group_unknown", /^Couldn't tell which group you mean/],
    ["group_no_create", /^Your role in that group can't create notes/],
    ["site_off", /^This site always asks/],
    ["group_not_named", /^Your question didn't name this group/],
    ["group_first", /^Is this the right group\?/],
    ["limit", /^Chat has reached the number of notes/],
    ["failed", /^The note couldn't be created automatically/],
  ])("says why it wasn't created at once: %s", async (reason, text) => {
    await show(draft({ reason }));
    expect(screen.getByText(text)).toBeInTheDocument();
  });

  it("says nothing for a reason it doesn't know", async () => {
    await show(draft({ reason: "from_a_newer_server" as ChatNoteReason }));
    expect(screen.queryByText(/from_a_newer_server/)).not.toBeInTheDocument();
    expect(button("Create note")).toBeEnabled();
  });

  it.each(HOSTILE_INPUTS)("draws nothing that loads or leads off the site, in the card or in full: %s", async (_name, markdown) => {
    await show(draft({ markdown, sources: [] }));
    await press(button("Show all"));
    const dialog = screen.getByRole("dialog", { name: "Note draft" });
    expect(document.querySelector("[inert]")!.textContent).not.toBe("");
    for (const area of [document.querySelector<HTMLElement>("[inert]")!, within(dialog).getByRole("region", { name: "Note draft", hidden: true })]) {
      expect(area.querySelectorAll(`${RESOURCE_ELEMENTS}, svg, [contenteditable], [style]`)).toHaveLength(0);
      for (const a of area.querySelectorAll("a")) expect(a.getAttribute("href")).toMatch(/^\/notes\//);
    }
  });
});

describe("creating", () => {
  it("sends the edited title and the picked folder, then shows the note where it is", async () => {
    await show(draft());
    makes();
    server.notes = [{ id: MADE, folderId: FOLDER }];
    type("  Week 52 ");
    await pickPlace("My notes / Meetings");
    expect(button("Location My notes / Meetings")).toBeInTheDocument();
    await press(button("Create note"));
    expect(sent(server, CREATE).map((r) => r.body)).toEqual([{ title: "Week 52", folder_id: FOLDER }]);
    expect(screen.getByText(/^Created/)).toHaveTextContent("Created ‹Last week›");
    expect(await screen.findByText("My notes / Meetings")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open" })).toHaveAttribute("href", "/n/alice/last-week");
    expect(screen.queryByLabelText("Title")).not.toBeInTheDocument();
  });

  it("reads the notes, the trash and the conversation again", async () => {
    const { queryClient } = await show(draft());
    makes();
    const invalidate = vi.spyOn(queryClient, "invalidateQueries");
    await press(button("Create note"));
    const keys = invalidate.mock.calls.map(([filters]) => filters?.queryKey);
    expect(keys).toEqual(expect.arrayContaining([["notes"], ["trash"]]));
    expect(sent(server, READ)).toHaveLength(1);
  });

  it("shows the note also when the conversation can't be read again", async () => {
    await show(draft());
    makes();
    server.on[READ] = () => refused(500, "internal");
    type("Week 52");
    await press(button("Create note"));
    expect(screen.getByText(/^Created/)).toHaveTextContent("Created ‹Week 52›");
    expect(button("Move to trash")).toBeEnabled();
  });

  it("two presses make one request, and nothing can be pressed or edited meanwhile", async () => {
    await show(draft());
    let answer!: () => void;
    const made = new Promise<void>((resolve) => (answer = resolve));
    server.on[CREATE] = async () => {
      await made;
      server.note = created();
      return { body: { note: { id: MADE, title: "Last week", path: "/n/alice/last-week" }, leftOut: 0 } };
    };
    fireEvent.click(button("Create note"));
    fireEvent.click(button("Create note"));
    await settle();
    expect(button("Create note")).toBeDisabled();
    expect(button("Cancel")).toBeDisabled();
    expect(title()).toBeDisabled();
    answer();
    await settle();
    expect(sent(server, CREATE)).toHaveLength(1);
  });

  it("needs a title", async () => {
    await show(draft());
    type("   ");
    expect(button("Create note")).toBeDisabled();
    type("x");
    expect(button("Create note")).toBeEnabled();
  });

  it.each([
    [404, "folder_not_found", "That folder doesn't exist any more. Choose another location."],
    [400, "folder_cross_space", "That folder doesn't exist any more. Choose another location."],
    [404, "group_not_found", "That group doesn't exist any more. Choose another location."],
    [403, "forbidden", "You can't create notes there. Choose another location."],
    [429, "too_many_requests", "Too many notes in a short time. Try again in a minute."],
    [400, "unsupported_block", "The note couldn't be created. Try again."],
    [500, "internal", "The note couldn't be created. Try again."],
    [413, "note_too_large", "This change would make the note larger than its size limit, so it wasn't saved."],
  ])("%s %s says so in its own words and keeps the edits", async (status, code, text) => {
    await show(draft());
    server.on[CREATE] = () => refused(status, code);
    type("Week 52");
    await pickPlace("My notes / Meetings");
    await press(button("Create note"));
    expect(screen.getByRole("alert")).toHaveTextContent(text);
    expect(screen.queryByText(/Words for a model/)).not.toBeInTheDocument();
    expect(title()).toHaveValue("Week 52");
    expect(button("Location My notes / Meetings")).toBeEnabled();
    expect(button("Create note")).toHaveFocus();
  });

  it("a deleted folder keeps its name on the card and leaves the list", async () => {
    await show(draft());
    await pickPlace("My notes / Meetings");
    server.folders = [];
    server.on[CREATE] = () => refused(404, "folder_not_found");
    await press(button("Create note"));
    pressTrigger(button("Location My notes / Meetings"));
    expect(await screen.findByRole("menuitemradio", { name: "My notes" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitemradio", { name: /Meetings/ })).not.toBeInTheDocument();
  });

  it("a group the person left is no longer offered", async () => {
    await show(draft());
    await pickPlace("Home project (group)");
    server.groups = [];
    server.on[CREATE] = () => refused(404, "group_not_found");
    await press(button("Create note"));
    pressTrigger(button("Location Home project (group)"));
    expect(await screen.findAllByRole("menuitemradio")).toHaveLength(3);
    expect(screen.queryByRole("menuitemradio", { name: /Home project/ })).not.toBeInTheDocument();
  });

  it("a busy server: the message only while the draft is still one", async () => {
    await show(draft());
    server.on[CREATE] = () => refused(409, "server_busy");
    await press(button("Create note"));
    expect(sent(server, READ)).toHaveLength(1);
    expect(screen.getByRole("alert")).toHaveTextContent("The server is busy. Try again in a moment.");

    server.note = draft({ creating: true });
    await press(button("Create note"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByText("Preparing the note…")).toBeInTheDocument();
  });

  it("a note made in another tab: the card becomes that note, with the focus on Open", async () => {
    await show(draft());
    server.on[CREATE] = () => {
      server.note = created();
      return refused(409, "server_busy");
    };
    await press(button("Create note"));
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Open" })).toHaveFocus();
  });

  it.each([
    [409, "conflict"],
    [404, "not_found"],
  ])("%s %s reads the conversation again", async (status, code) => {
    await show(draft());
    server.on[CREATE] = () => {
      server.note = created({ note: undefined });
      return refused(status, code);
    };
    await press(button("Create note"));
    expect(screen.getByText("This note can't be opened now.")).toBeInTheDocument();
    expect(screen.queryByRole("alert")).not.toBeInTheDocument();
  });
});

describe("a note the server is creating", () => {
  it("can't be used until it is there", async () => {
    const { queryClient } = await show(draft({ creating: true }));
    expect(screen.getByText("Preparing the note…")).toBeInTheDocument();
    expect(screen.queryByText("Not created yet")).not.toBeInTheDocument();
    expect(button("Create note")).toBeDisabled();
    expect(button("Cancel")).toBeDisabled();
    expect(title()).toBeDisabled();
    expect(button(/^Location/)).toBeDisabled();
    server.note = created();
    await queryClient.invalidateQueries();
    expect(await screen.findByRole("link", { name: "Open" })).toBeInTheDocument();
    expect(document.body).toHaveFocus();
  });
});

describe("groups", () => {
  it("a suggested group: its place, the server's count and the sources it won't name", async () => {
    const sources = [...draft().sources, { noteId: MADE, title: "Bob's list", groupId: null }];
    await show(draft({ sources, group: { id: HOME_GROUP, name: "Home project", members: 5 } }));
    expect(button("Location Home project (group)")).toBeInTheDocument();
    expect(screen.getByText("The group's 5 members can see it as soon as it's created.")).toBeInTheDocument();
    expect(screen.getByText("2 notes from outside this group won't be named in the note.")).toBeInTheDocument();
    expect(sent(server, `GET /api/groups/${HOME_GROUP}/roles`)).toHaveLength(0);
  });

  it("a picked group: counts the members whose role can read, once the roles are there", async () => {
    await show(draft());
    let answer!: () => void;
    const loaded = new Promise<void>((resolve) => (answer = resolve));
    server.on[`GET /api/groups/${HOME_GROUP}/roles`] = async () => {
      await loaded;
      return { body: server.roles[HOME_GROUP] };
    };
    await pickPlace("Home project (group) / Launch");
    expect(screen.queryByText(/as soon as it's created/)).not.toBeInTheDocument();
    expect(screen.getByText("1 note from outside this group won't be named in the note.")).toBeInTheDocument();
    answer();
    await settle();
    expect(screen.getByText("The group's 4 members can see it as soon as it's created.")).toBeInTheDocument();
    makes(created({ group: { id: HOME_GROUP, name: "Home project", members: 4 } }));
    await press(button("Create note"));
    expect(sent(server, CREATE).map((r) => r.body)).toEqual([{ title: "Last week", group_id: HOME_GROUP, folder_id: "g1" }]);
    expect(screen.getByText("Home project (group) · 4 members can see it")).toBeInTheDocument();
  });

  it("offers only places where the person can create notes", async () => {
    await show(draft());
    pressTrigger(button(/^Location/));
    const items = await screen.findAllByRole("menuitemradio");
    expect(items.map((i) => i.getAttribute("aria-label"))).toEqual([
      "My notes",
      "My notes / Meetings",
      "My notes / Meetings / 2026",
      "Home project (group)",
      "Home project (group) / Launch",
    ]);
    expect(items.map((i) => i.textContent)).toEqual(["My notes", "Meetings", "2026", "Home project (group)", "Launch"]);
    expect(items[0]).toBeChecked();
  });

  it.each([
    ["with the right", adminRole(), true],
    ["without the right", memberRole(), false],
  ])("until the conversation is read again, trash is offered only %s", async (_name, role, offered) => {
    await show(draft({ group: { id: HOME_GROUP, name: "Home project", members: 5 } }), [groupDto({ id: HOME_GROUP, name: "Home project" }, role)]);
    makes();
    server.on[READ] = () => refused(500, "internal");
    await press(button("Create note"));
    expect(screen.getByRole("link", { name: "Open" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Move to trash" }) !== null).toBe(offered);
  });
});

describe("a created note", () => {
  it("made automatically says so, and what was left out", async () => {
    await show(created({ automatic: true, leftOut: 1 }));
    expect(screen.getByText("Created automatically · My notes")).toBeInTheDocument();
    expect(screen.getByText("1 outside image or media file was left out.")).toBeInTheDocument();
  });

  it("offers trash only with the right", async () => {
    await show(created({}, { canDelete: false }));
    expect(screen.getByRole("link", { name: "Open" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Move to trash" })).not.toBeInTheDocument();
  });

  it("opens in this tab", async () => {
    await show(created());
    await press(screen.getByRole("link", { name: "Open" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/n/alice/last-week");
  });

  it("goes to the trash and back, with the focus on the next button each time", async () => {
    await show(created());
    server.on[`DELETE /api/notes/${MADE}`] = () => {
      server.note = created({}, { trashed: true });
      return { status: 204 };
    };
    server.on["POST /api/trash/restore"] = () => {
      server.note = created();
      return { body: { restored: [{ id: MADE, folderId: null }], skipped: [] } };
    };
    await press(button("Move to trash"));
    expect(screen.getByText(/is in the trash$/)).toHaveTextContent("‹Last week› is in the trash");
    expect(button("Undo")).toHaveFocus();
    expect(sent(server, READ)).toHaveLength(1);
    await press(button("Undo"));
    expect(sent(server, "POST /api/trash/restore").map((r) => r.body)).toEqual([{ ids: [MADE] }]);
    expect(screen.getByRole("link", { name: "Open" })).toHaveFocus();
    expect(sent(server, READ)).toHaveLength(2);
  });

  it("a refused move to the trash says so", async () => {
    await show(created());
    server.on[`DELETE /api/notes/${MADE}`] = () => refused(403, "forbidden");
    await press(button("Move to trash"));
    expect(screen.getByRole("alert")).toHaveTextContent("You don't have permission to do that.");
  });

  it("an undo that restored nothing shows what became of the note", async () => {
    await show(created({}, { trashed: true }));
    server.on["POST /api/trash/restore"] = () => {
      server.note = created({ note: undefined });
      return { body: { restored: [], skipped: [{ id: MADE, reason: "not_found" }] } };
    };
    await press(button("Undo"));
    expect(screen.getByText("This note can't be opened now.")).toBeInTheDocument();
    expect(document.body).not.toHaveFocus();
  });
});

describe("a dropped draft", () => {
  it("can be looked at again, with the edits, and the focus follows", async () => {
    await show(draft());
    server.on[PATCH] = (body) => {
      server.note = draft({ state: (body as { state: "draft" | "dropped" }).state });
      return { body: server.note };
    };
    type("Week 52");
    await press(button("Cancel"));
    expect(screen.getByText("The draft wasn't created.")).toBeInTheDocument();
    expect(button("Look again")).toHaveFocus();
    await press(button("Look again"));
    expect(sent(server, PATCH).map((r) => r.body)).toEqual([{ state: "dropped" }, { state: "draft" }]);
    expect(title()).toHaveValue("Week 52");
    expect(button("Create note")).toHaveFocus();
  });

  it("the focus stays where the person went meanwhile", async () => {
    await show(draft());
    server.on[PATCH] = () => {
      server.note = draft({ state: "dropped" });
      return { body: server.note };
    };
    fireEvent.click(button("Cancel"));
    button("Elsewhere").focus();
    await settle();
    expect(button("Look again")).toBeInTheDocument();
    expect(button("Elsewhere")).toHaveFocus();
  });
});

describe("the whole draft", () => {
  const dialog = () => screen.getByRole("dialog", { name: "Note draft" });

  it("shares the title and the place with the card, and closing it returns to Show all", async () => {
    await show(draft());
    type("Week 52");
    await press(button("Show all"));
    const field = within(dialog()).getByLabelText("Title");
    expect(field).toHaveValue("Week 52");
    fireEvent.change(field, { target: { value: "Week 53" } });
    await pickPlace("My notes / Meetings", dialog());
    await press(within(dialog()).getByRole("button", { name: "Close" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(title()).toHaveValue("Week 53");
    expect(button("Location My notes / Meetings")).toBeInTheDocument();
    expect(button("Show all")).toHaveFocus();
  });

  it("has all of a long text, of which the card shows the start", async () => {
    await show(draft({ markdown: `${"word ".repeat(1000)}\n\nThe very end.` }));
    expect(screen.queryByText("The very end.")).not.toBeInTheDocument();
    await press(button("Show all"));
    expect(within(dialog()).getByText("The very end.")).toBeInTheDocument();
  });

  it("creating from it closes it and goes to Open", async () => {
    await show(draft());
    makes();
    await press(button("Show all"));
    await press(within(dialog()).getByRole("button", { name: "Create note" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    await settle();
    expect(screen.getByRole("link", { name: "Open" })).toHaveFocus();
  });

  it("a refusal shows in it, with the focus on Create note", async () => {
    await show(draft());
    server.on[CREATE] = () => refused(500, "internal");
    await press(button("Show all"));
    await press(within(dialog()).getByRole("button", { name: "Create note" }));
    expect(within(dialog()).getByRole("alert")).toHaveTextContent("The note couldn't be created. Try again.");
    expect(within(dialog()).getByRole("button", { name: "Create note" })).toHaveFocus();
  });

  it("a link in its text closes it and opens the note", async () => {
    await show(draft({ markdown: `See /notes/${MADE}.`, sources: [] }));
    await press(button("Show all"));
    fireEvent.click(within(dialog()).getByRole("link", { name: `/notes/${MADE}` }));
    await settle();
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(screen.getByTestId("where")).toHaveTextContent(`/notes/${MADE}`);
  });

  it("is a full page with Back on phones", async () => {
    stubLayoutTier("phone");
    await show(draft());
    await press(button("Show all"));
    expect(dialog()).toHaveClass("fixed", "inset-0");
    await press(within(dialog()).getByRole("button", { name: "Back" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});
