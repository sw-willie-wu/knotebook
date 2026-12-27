import { describe, expect, it } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, render, screen } from "@testing-library/react";
import { MemoryRouter, useLocation, useNavigate, useNavigationType, type InitialEntry } from "react-router";
import type { SplitSide } from "@/lib/note-page-controls";
import { useSplitNoteActions } from "./use-split-note-actions";

const A = "aaaaaaaa-1111-4111-8111-111111111111";
const B = "bbbbbbbb-2222-4222-8222-222222222222";
const C = "cccccccc-3333-4333-8333-333333333333";

const handle: { leave: (noteId: string | undefined) => void; go: (to: string, replace?: boolean) => void } = { leave: () => {}, go: () => {} };

function Probe({ side }: { side: SplitSide }) {
  const { leaveNote } = useSplitNoteActions(side);
  const navigate = useNavigate();
  const location = useLocation();
  const type = useNavigationType();
  handle.leave = leaveNote;
  handle.go = (to, replace) => void navigate(to, { replace });
  return (
    <>
      <p data-testid="url" data-type={type}>{`${location.pathname}${location.search}${location.hash}`}</p>
      <p data-testid="state">{JSON.stringify(location.state ?? null)}</p>
    </>
  );
}

function renderAt(side: SplitSide, entry: InitialEntry, { secondOpened = true } = {}) {
  const queryClient = new QueryClient();
  if (secondOpened) queryClient.setQueryData(["note", B], { id: B });
  render(
    <QueryClientProvider client={queryClient}>
      <MemoryRouter initialEntries={[entry]}>
        <Probe side={side} />
      </MemoryRouter>
    </QueryClientProvider>,
  );
}

const url = () => screen.getByTestId("url");
const state = () => JSON.parse(screen.getByTestId("state").textContent!) as Record<string, unknown> | null;

describe("leaveNote", () => {
  describe("second view", () => {
    it("drops only the second id, with replace, keeping the other parameters, the hash and the state", () => {
      renderAt("second", { pathname: "/n/alice/a", search: `?q=1&pane=${B}`, hash: "#h", state: { keep: 1 } });
      act(() => handle.leave(B));
      expect(url()).toHaveTextContent(/^\/n\/alice\/a\?q=1#h$/);
      expect(url()).toHaveAttribute("data-type", "REPLACE");
      expect(state()).toEqual({ keep: 1 });
    });

    it("builds on history when the router hasn't rendered the first note's canonical replace yet", () => {
      renderAt("second", `/notes/${A}?pane=${B}`);
      act(() => {
        handle.go(`/n/alice/a?pane=${B}`, true);
        handle.leave(B);
      });
      expect(url()).toHaveTextContent(/^\/n\/alice\/a$/);
    });

    it("under a modal route it drops the id from the page behind the modal, and the modal's address stays", () => {
      const background = { pathname: "/n/alice/a", search: `?pane=${B}`, hash: "", key: "bg", state: null };
      renderAt("second", { pathname: "/settings/profile", state: { backgroundLocation: background, other: true } });
      act(() => handle.leave(B));
      expect(url()).toHaveTextContent(/^\/settings\/profile$/);
      expect(state()).toEqual({ backgroundLocation: { ...background, search: "" }, other: true });
    });

    it("does nothing once the second id names another note", () => {
      renderAt("second", `/n/alice/a?pane=${C}`);
      act(() => handle.leave(B));
      expect(url()).toHaveTextContent(`/n/alice/a?pane=${C}`);
      expect(url()).toHaveAttribute("data-type", "POP");
    });
  });

  describe("first view", () => {
    it("while comparing, replaces with the second note's address and nothing of the first's", () => {
      renderAt("first", `/n/alice/a?pane=${B.toUpperCase()}#h`);
      act(() => handle.leave(A));
      expect(url()).toHaveTextContent(new RegExp(`^/notes/${B}$`));
      expect(url()).toHaveAttribute("data-type", "REPLACE");
    });

    it("builds on history: a second note opened a moment ago is the one handed the page", () => {
      renderAt("first", "/n/alice/a");
      act(() => {
        handle.go(`/n/alice/a?pane=${B}`);
        handle.leave(A);
      });
      expect(url()).toHaveTextContent(new RegExp(`^/notes/${B}$`));
    });

    it("goes home when the second note hasn't opened", () => {
      renderAt("first", `/n/alice/a?pane=${B}`, { secondOpened: false });
      act(() => handle.leave(A));
      expect(url()).toHaveTextContent(/^\/$/);
      expect(url()).toHaveAttribute("data-type", "REPLACE");
    });

    it("goes home when there is no second note, or when it names this note", () => {
      renderAt("first", "/n/alice/a?q=1");
      act(() => handle.leave(A));
      expect(url()).toHaveTextContent(/^\/$/);
      expect(url()).toHaveAttribute("data-type", "REPLACE");

      act(() => handle.go(`/n/alice/a?pane=${A.toUpperCase()}`));
      act(() => handle.leave(A));
      expect(url()).toHaveTextContent(/^\/$/);
    });
  });
});
