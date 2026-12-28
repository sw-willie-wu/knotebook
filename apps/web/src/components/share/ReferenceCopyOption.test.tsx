import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import type { ReferenceCopyPreviewDto } from "@knotebook/shared";
import type { ReferenceCopy } from "@/api/reference-copy";
import i18n from "@/i18n";
import type { ReferenceCopyTarget } from "@/lib/reference-copy-text";
import { copyPreview } from "@/test/reference-copy-fixtures";
import { ReferenceCopyOption } from "./ReferenceCopyOption";

const MB = 1024 * 1024;

interface HostProps {
  state?: ReferenceCopy["state"];
  preview?: Partial<ReferenceCopyPreviewDto>;
  target?: ReferenceCopyTarget;
  noteCount?: number;
  disabled?: boolean;
  retry?: () => void;
}

function Host({ state = "ready", preview = {}, target = "group", noteCount = 1, disabled = false, retry = () => {} }: HostProps) {
  const [checked, setChecked] = useState(true);
  const copy: ReferenceCopy = {
    state,
    preview: state === "ready" ? copyPreview(preview) : null,
    checked,
    setChecked,
    retry,
    confirmDisabled: false,
    send: false,
  };
  return <ReferenceCopyOption copy={copy} target={target} noteCount={noteCount} disabled={disabled} />;
}

function show(props: HostProps) {
  cleanup();
  return render(<Host {...props} />);
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
});
afterEach(async () => {
  await i18n.changeLanguage("en");
});

describe("ReferenceCopyOption", () => {
  it("loading: a status line only", () => {
    show({ state: "loading" });
    expect(screen.getByRole("status")).toHaveTextContent("Checking the references…");
    expect(screen.queryByRole("checkbox")).toBeNull();
  });

  it("off, or nothing to say: nothing at all", () => {
    expect(show({ state: "off" }).container).toBeEmptyDOMElement();
    expect(show({ preview: {} }).container).toBeEmptyDOMElement();
  });

  it("failed: the line and Retry, no checkbox", () => {
    const retry = vi.fn();
    show({ state: "failed", retry });
    expect(screen.getByText("Couldn't check the references. If you continue, their files and links stay in their current space.")).toBeInTheDocument();
    expect(screen.queryByRole("checkbox")).toBeNull();
    fireEvent.click(screen.getByRole("button", { name: "Retry" }));
    expect(retry).toHaveBeenCalledTimes(1);
  });

  it("files and links: ticked, the helper line describes the box and follows it, and the label is clickable", () => {
    show({ preview: { files: 3, fileBytes: 24 * MB, links: 2 } });
    const box = screen.getByRole("checkbox", { name: "Copy 3 files (24 MB) and 2 links into this group" });
    expect(box).toBeChecked();
    expect(box).toHaveAccessibleDescription("Anyone who can read the note, and the members of this group's library, can then see them.");
    fireEvent.click(screen.getByText("Copy 3 files (24 MB) and 2 links into this group"));
    expect(box).not.toBeChecked();
    expect(box).toHaveAccessibleDescription(
      "If you don't copy them, the references keep pointing at the items in their current space, and people who aren't members of that space's library can't see them.",
    );
  });

  it("several notes: the helper line speaks of notes", () => {
    show({ preview: { files: 1, fileBytes: 10 }, noteCount: 2 });
    expect(screen.getByRole("checkbox")).toHaveAccessibleDescription(
      "Anyone who can read the notes, and the members of this group's library, can then see them.",
    );
  });

  it("one's own library: its own label and helper line", () => {
    show({ preview: { links: 1 }, target: "personal" });
    expect(screen.getByRole("checkbox", { name: "Copy 1 link into your library" })).toHaveAccessibleDescription(
      "Only you can see them, and anyone you later share the copy with.",
    );
  });

  it("zh-TW: files only, links only and both", async () => {
    await i18n.changeLanguage("zh-TW");
    show({ preview: { files: 3, fileBytes: 24 * MB } });
    expect(screen.getByRole("checkbox", { name: "把 3 個檔案（24 MB）複製到這個群組" })).toHaveAccessibleDescription(
      "複製後，讀得到筆記的人和這個群組空間資料庫的成員都看得到這些項目。",
    );
    show({ preview: { links: 2 } });
    expect(screen.getByRole("checkbox", { name: "把 2 個連結複製到這個群組" })).toBeInTheDocument();
    show({ preview: { files: 1, fileBytes: 1024, links: 2 }, target: "personal" });
    expect(screen.getByRole("checkbox", { name: "把 1 個檔案（1 KB）和 2 個連結複製到你的空間資料庫" })).toBeInTheDocument();
  });

  it("only items that can't be read, or notes: those lines without a checkbox", () => {
    show({ preview: { unreadable: 2, notes: 1 } });
    expect(screen.queryByRole("checkbox")).toBeNull();
    expect(screen.getByText("2 items you can't access aren't copied; their references stay as they are.")).toBeInTheDocument();
    expect(screen.getByText("1 referenced note isn't copied along.")).toBeInTheDocument();
  });

  it.each([
    ["storage", "group", "This group doesn't have enough storage space for these files. Clear the box to leave them out, or ask a site admin for more space."],
    ["storage", "personal", "You don't have enough storage space for these files. Clear the box to leave them out, or ask a site admin for more space."],
    ["links", "group", "That library can't take this many more links (the limit is 10,000). Clear the box to continue without them."],
  ] as const)("blocked by %s (%s): an alert that describes the box and goes away when it is unticked", (blocked, target, text) => {
    show({ preview: { files: 1, fileBytes: 10, links: 1, blocked }, target });
    const alert = screen.getByRole("alert");
    expect(alert).toHaveTextContent(text);
    const box = screen.getByRole("checkbox");
    expect(box.getAttribute("aria-describedby")!.split(" ")).toContain(alert.id);
    fireEvent.click(box);
    expect(screen.queryByRole("alert")).toBeNull();
  });

  it("while the action runs the box and Retry are disabled", () => {
    show({ preview: { files: 1 }, disabled: true });
    expect(screen.getByRole("checkbox")).toBeDisabled();
    show({ state: "failed", disabled: true });
    expect(screen.getByRole("button", { name: "Retry" })).toBeDisabled();
  });
});
