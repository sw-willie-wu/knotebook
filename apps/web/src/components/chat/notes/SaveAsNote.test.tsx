import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { dismissAllToasts } from "@/components/ui/toast";
import "@/i18n/chat-strings";
import { stubLayoutTier } from "@/test/layout-tier";
import { CID, fakeServer, HOME_GROUP, MADE, MID, pickPlace, press, refused, renderInChat, sent, settle, type FakeServer } from "./notes-test-host";
import { SaveAsNote } from "./SaveAsNote";

const SAVE = `POST /api/ai/chat/messages/${MID}/note`;

let server: FakeServer;
async function show() {
  server = fakeServer();
  await renderInChat(<SaveAsNote messageId={MID} text={"Some words first.\n\n## Still open\n\n- The list"} conversationId={CID} />);
  await press(screen.getByRole("button", { name: "Save as a note" }));
}
const dialog = () => screen.getByRole("dialog", { name: "Save as a note" });
const title = () => within(dialog()).getByLabelText("Title");
const save = () => within(dialog()).getByRole("button", { name: "Save as a note" });
const opener = () => screen.getByRole("button", { name: "Save as a note" });

beforeEach(() => dismissAllToasts());
afterEach(() => {
  vi.unstubAllGlobals();
});

describe("saving an answer as a note", () => {
  it("suggests the first heading, sends no text of the answer, and offers to open the note", async () => {
    await show();
    server.on[SAVE] = () => ({ status: 201, body: { note: { id: MADE, title: "Still open", path: "/n/alice/still-open" }, leftOut: 1 } });
    expect(title()).toHaveValue("Still open");
    expect(within(dialog()).getByRole("button", { name: "Location My notes" })).toBeInTheDocument();
    await press(save());
    expect(sent(server, SAVE).map((r) => r.body)).toEqual([{ title: "Still open" }]);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    expect(opener()).toHaveFocus();
    expect(screen.getByText("Saved as a note")).toBeInTheDocument();
    expect(screen.getByText("1 outside image or media file was left out.")).toBeInTheDocument();
    await press(screen.getByRole("button", { name: "Open" }));
    expect(screen.getByTestId("where")).toHaveTextContent("/n/alice/still-open");
  });

  it("a group shows how many people will see it", async () => {
    await show();
    await pickPlace("Home project (group)", dialog());
    expect(within(dialog()).getByText("The group's 4 members can see it as soon as it's created.")).toBeInTheDocument();
    server.on[SAVE] = () => refused(403, "forbidden");
    await press(save());
    expect(sent(server, SAVE).map((r) => r.body)).toEqual([{ title: "Still open", group_id: HOME_GROUP }]);
  });

  it.each([
    [400, "unsupported_block", "This answer has something a note can't hold. Copy it instead."],
    [400, "empty_content", "This answer has something a note can't hold. Copy it instead."],
    [404, "folder_not_found", "That folder doesn't exist any more. Choose another location."],
    [409, "server_busy", "The server is busy. Try again in a moment."],
    [500, "internal", "The note couldn't be created. Try again."],
  ])("%s %s keeps the edits and the focus", async (status, code, text) => {
    await show();
    server.on[SAVE] = () => refused(status, code);
    fireEvent.change(title(), { target: { value: "Mine" } });
    await press(save());
    expect(within(dialog()).getByRole("alert")).toHaveTextContent(text);
    expect(title()).toHaveValue("Mine");
    expect(save()).toHaveFocus();
  });

  it("closing keeps the edits; Cancel starts over", async () => {
    await show();
    fireEvent.change(title(), { target: { value: "Mine" } });
    fireEvent.keyDown(dialog(), { key: "Escape" });
    await settle();
    await press(opener());
    expect(title()).toHaveValue("Mine");
    await press(within(dialog()).getByRole("button", { name: "Cancel" }));
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    await press(opener());
    expect(title()).toHaveValue("Still open");
  });

  it("stays open while it is saving", async () => {
    await show();
    let answer!: () => void;
    const saved = new Promise<void>((resolve) => (answer = resolve));
    server.on[SAVE] = async () => {
      await saved;
      return { status: 201, body: { note: { id: MADE, title: "x", path: "/n/alice/x" }, leftOut: 0 } };
    };
    fireEvent.click(save());
    await settle();
    expect(save()).toBeDisabled();
    fireEvent.keyDown(dialog(), { key: "Escape" });
    expect(dialog()).toBeInTheDocument();
    answer();
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
  });

  it("needs a title", async () => {
    await show();
    fireEvent.change(title(), { target: { value: " " } });
    expect(save()).toBeDisabled();
  });

  it("is a sheet on phones", async () => {
    stubLayoutTier("phone");
    await show();
    expect(dialog()).toHaveClass("kb-sheet");
    expect(title()).toHaveValue("Still open");
  });
});
