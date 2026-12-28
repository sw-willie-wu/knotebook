import { render } from "@testing-library/react";
import type { ReactNode } from "react";
import { describe, expect, it, vi } from "vitest";
import { PassageCommentButton } from "./PassageCommentButton";

vi.mock("@blocknote/react", () => ({
  useBlockNoteEditor: () => ({ prosemirrorState: { doc: {} } }),
  useComponentsContext: () => ({ FormattingToolbar: { Button: ({ icon, label }: { icon: ReactNode; label: string }) => <button type="button" aria-label={label}>{icon}</button> } }),
}));
vi.mock("@/lib/comments-context", () => ({ useComments: () => ({ open: vi.fn() }) }));

describe("PassageCommentButton", () => {
  it("is drawn as a sticky note, not the AI chat's speech bubbles", () => {
    const { container } = render(<PassageCommentButton range={() => null} />);
    expect(container.querySelector("svg")).toHaveAttribute("data-icon", "sticky-note");
  });
});
