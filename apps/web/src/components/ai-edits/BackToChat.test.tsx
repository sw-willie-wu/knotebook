import { act, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { BrowserRouter, Link, Route, Routes, useLocation } from "react-router";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import i18n from "@/i18n";
import { chatHistoryIdx, rememberChatPlace, type ChatSource } from "@/lib/chat-return";
import { BackToChat } from "./BackToChat";

const CID = "11111111-1111-4111-8111-111111111111";
const NOTE = "/notes/22222222-2222-4222-8222-222222222222";

function Chat({ known }: { known: boolean }) {
  const { key } = useLocation();
  if (known) rememberChatPlace(key, null);
  const fromChat: ChatSource = { id: CID, key, idx: chatHistoryIdx() };
  return (
    <Link to={NOTE} state={{ fromChat }}>
      open the note
    </Link>
  );
}

function Where() {
  const { pathname, key } = useLocation();
  return <output data-testid="where">{`${pathname} ${key}`}</output>;
}
const where = () => screen.getByTestId("where").textContent;
const back = () => screen.queryByRole("link", { name: "Chat" });

const mount = (known = true) =>
  render(
    <BrowserRouter>
      <Routes>
        <Route path="/chat/:id" element={<Chat known={known} />} />
        <Route path="/notes/:id" element={<BackToChat />} />
        <Route path="*" element={<p>list</p>} />
      </Routes>
      <Where />
    </BrowserRouter>,
  );

beforeEach(async () => {
  await i18n.changeLanguage("en");
});
afterEach(() => window.history.replaceState(null, "", "/"));

describe("the way back to the conversation", () => {
  it("goes back to the history entry the note was opened from, adding none", async () => {
    window.history.replaceState(null, "", `/chat/${CID}`);
    mount();
    const chat = where();
    const length = window.history.length;
    fireEvent.click(screen.getByText("open the note"));
    expect(where()).toContain(NOTE);
    expect(back()).toHaveAttribute("href", `/chat/${CID}`);
    fireEvent.click(back()!);
    await waitFor(() => expect(where()).toBe(chat));
    expect(window.history.length).toBeLessThanOrEqual(length + 1);
  });

  it("pressed twice in a row it still goes back only once", async () => {
    window.history.replaceState(null, "", `/chat/${CID}`);
    mount();
    fireEvent.click(screen.getByText("open the note"));
    // Counted here: unlike a browser, jsdom drops the first of two steps back asked for at once.
    const go = vi.spyOn(window.history, "go");
    const link = back()!;
    fireEvent.click(link);
    fireEvent.click(link);
    expect(go.mock.calls).toEqual([[-1]]);
    go.mockRestore();
    await waitFor(() => expect(where()).toContain(`/chat/${CID}`));
  });

  it("without a history index it takes the note's place in the history", async () => {
    mount();
    act(() => rememberChatPlace("lost", null));
    window.history.replaceState({ usr: { fromChat: { id: CID, key: "lost", idx: null } }, key: "note", idx: 0 }, "", NOTE);
    act(() => void window.dispatchEvent(new PopStateEvent("popstate")));
    const length = window.history.length;
    fireEvent.click(back()!);
    await waitFor(() => expect(where()).toContain(`/chat/${CID}`));
    expect(window.history.length).toBe(length);
  });

  it("a note opened directly, and one whose conversation this page never showed, have none", () => {
    window.history.replaceState(null, "", NOTE);
    const { unmount } = mount();
    expect(back()).toBeNull();
    unmount();
    window.history.replaceState(null, "", `/chat/${CID}`);
    window.history.replaceState({ usr: null, key: "unknown", idx: 0 }, "", `/chat/${CID}`);
    mount(false);
    fireEvent.click(screen.getByText("open the note"));
    expect(where()).toContain(NOTE);
    expect(back()).toBeNull();
  });
});
