import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen } from "@testing-library/react";
import { MemoryRouter, Route, Routes, useLocation } from "react-router";
import type { NoteReferenceDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { ReferenceRow } from "./ReferenceRow";

const noteRef: NoteReferenceDto = { id: "r-note", kind: "note", accessible: true, noteId: "n-alpha", title: "Alpha", path: "/n/alice/alpha" };

function Where() {
  const location = useLocation();
  return <div data-testid="where">{JSON.stringify({ path: location.pathname, state: location.state })}</div>;
}

function renderRow(owner: Parameters<typeof ReferenceRow>[0]["owner"]) {
  render(
    <MemoryRouter initialEntries={["/chat"]}>
      <Routes>
        <Route path="*" element={<><ul><ReferenceRow reference={noteRef} owner={owner} canEdit={false} onRemove={vi.fn()} removeDisabled={false} /></ul><Where /></>} />
      </Routes>
    </MemoryRouter>,
  );
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  await import("@/i18n/references-strings");
});

describe("ReferenceRow note link state", () => {
  it("hands the owner's navigation state to the note it opens", () => {
    renderRow({ fileHref: () => "", noteLinkState: { openChat: "c1" } });
    fireEvent.click(screen.getByRole("link", { name: i18n.t("references.open") }));
    expect(JSON.parse(screen.getByTestId("where").textContent!)).toEqual({ path: "/n/alice/alpha", state: { openChat: "c1" } });
  });

  it("sends no state when the owner gives none", () => {
    renderRow({ fileHref: () => "" });
    fireEvent.click(screen.getByRole("link", { name: i18n.t("references.open") }));
    expect(JSON.parse(screen.getByTestId("where").textContent!)).toEqual({ path: "/n/alice/alpha", state: null });
  });
});
