import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18n from "@/i18n";
import "@/i18n/chat-strings";
import type { SpaceFileUploadRow } from "@/components/references/use-space-file-uploads";
import { pressTrigger } from "@/test/menu-trigger";
import { stubLayoutTier } from "@/test/layout-tier";
import { ComposerAddHost, ComposerAddMenu, UploadChips, useComposerAdd, type ComposerAddOwner } from "./ComposerAddMenu";

interface Mounted {
  name: string;
  props: Record<string, unknown>;
  focused: Element | null;
}

const mounted = vi.hoisted(() => [] as Mounted[]);

// Stand-ins prove the dialogs come through the lazy references module: a static import of the real ones would render those instead.
vi.mock("@/components/references/ReferencesLazy", async () => {
  const { useLayoutEffect, useState } = await import("react");
  const fake = (name: string) =>
    function FakeDialog(props: Record<string, unknown> & { onClose: () => void }) {
      const [first] = useState(props);
      useLayoutEffect(() => {
        mounted.push({ name, props: first, focused: document.activeElement });
      }, [first]);
      return (
        <div role="dialog" aria-label={name}>
          <button type="button" onClick={props.onClose}>
            close {name}
          </button>
        </div>
      );
    };
  return { NotePickerDialog: fake("notes"), LibraryPickerDialog: fake("library"), AddLinkDialog: fake("link") };
});

const ADDED: ReadonlySet<string> = new Set(["item-1"]);
const owner: ComposerAddOwner = {
  space: { kind: "user" },
  useAdd: () => ({ mutate: vi.fn(), isPending: false }),
  useAddLink: () => ({ mutate: vi.fn(), isPending: false }),
  noteCandidates: { queryKey: (q) => ["notes", q], fetch: () => Promise.resolve([]), limit: 50, needsQuery: true },
  pickNotesLabel: "Pick notes",
};

function Harness({ side = "top", multiple = true, onFiles = () => {} }: { side?: "top" | "bottom"; multiple?: boolean; onFiles?: (files: File[]) => void }) {
  const control = useComposerAdd();
  return (
    <>
      <ComposerAddMenu control={control} side={side} />
      <ComposerAddHost control={control} multiple={multiple} onFiles={onFiles} owner={owner} addedItemIds={ADDED} />
    </>
  );
}

const plus = () => screen.getByRole("button", { name: "Add references" });
const fileInput = () => screen.getByTestId<HTMLInputElement>("composer-file-input");

async function choose(name: string) {
  pressTrigger(plus());
  await act(async () => {
    fireEvent.click(screen.getByRole("menuitem", { name }));
  });
}

beforeEach(async () => {
  mounted.length = 0;
  await i18n.changeLanguage("en");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("ComposerAddMenu", () => {
  it("is a menu button named Add references", () => {
    render(<Harness />);
    const button = plus();
    expect(button).toHaveAttribute("aria-haspopup", "menu");
    expect(button).toHaveAttribute("aria-expanded", "false");
    pressTrigger(button);
    expect(button).toHaveAttribute("aria-expanded", "true");
  });

  it.each(["top", "bottom"] as const)("lists the four ways to add, in order, opening on the %s side", (side) => {
    render(<Harness side={side} />);
    pressTrigger(plus());
    const menu = screen.getByRole("menu");
    expect(menu).toHaveAttribute("data-side", side);
    expect(within(menu).getAllByRole("menuitem").map((item) => item.textContent)).toEqual([
      "Upload a file",
      "Pick from your space library",
      "Add a link",
      "Pick notes",
    ]);
  });

  it("the items read the same in Traditional Chinese, with the space library named as such", async () => {
    await i18n.changeLanguage("zh-TW");
    render(<Harness />);
    pressTrigger(screen.getByRole("button", { name: "加入參考資料" }));
    expect(screen.getAllByRole("menuitem").map((item) => item.textContent)).toEqual(["上傳檔案", "從你的空間資料庫選取", "新增連結", "選取筆記"]);
  });

  it("is a bottom sheet titled Add references on a phone", () => {
    stubLayoutTier("phone");
    render(<Harness />);
    pressTrigger(plus());
    const menu = screen.getByRole("menu");
    expect(menu).toHaveAttribute("data-menu-sheet");
    expect(within(menu).getByText("Add references")).toBeInTheDocument();
  });

  it("Upload clicks the file input while the menu is still open, and the input outlives the menu", async () => {
    const onFiles = vi.fn();
    render(<Harness onFiles={onFiles} />);
    const clicks: boolean[] = [];
    fileInput().addEventListener("click", (event) => {
      clicks.push(screen.queryByRole("menu") !== null);
      event.preventDefault();
    });
    await choose("Upload a file");
    expect(clicks).toEqual([true]);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    const file = new File(["x"], "report.pdf", { type: "application/pdf" });
    fireEvent.change(fileInput(), { target: { files: [file] } });
    expect(onFiles).toHaveBeenCalledWith([file]);
    expect(fileInput().value).toBe("");
  });

  it.each([true, false])("the file input takes several files only when asked (multiple: %s)", (multiple) => {
    render(<Harness multiple={multiple} />);
    expect(fileInput().multiple).toBe(multiple);
  });

  it("each dialog mounts only after its item is chosen, with focus on the + button, and unmounts when closed", async () => {
    render(<Harness />);
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    for (const [item, name] of [
      ["Pick notes", "notes"],
      ["Pick from your space library", "library"],
      ["Add a link", "link"],
    ] as const) {
      await choose(item);
      const dialog = await screen.findByRole("dialog", { name });
      expect(mounted.at(-1)!.name).toBe(name);
      expect(mounted.at(-1)!.focused).toBe(plus());
      fireEvent.click(within(dialog).getByRole("button", { name: `close ${name}` }));
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
    }
    expect(mounted.map((m) => m.name)).toEqual(["notes", "library", "link"]);
  });

  it("the library picker opens on files with the switch to links, and gets the items already referenced", async () => {
    render(<Harness />);
    await choose("Pick from your space library");
    await screen.findByRole("dialog", { name: "library" });
    const { props } = mounted.at(-1)!;
    expect(props).toMatchObject({ kind: "file", kindSwitch: true, space: { kind: "user" } });
    expect(props.addedItemIds).toBe(ADDED);
    expect(props.owner).toBe(owner);
  });

  it("closing the menu without choosing a dialog item mounts nothing", async () => {
    render(<Harness />);
    pressTrigger(plus());
    fireEvent.keyDown(screen.getByRole("menu"), { key: "Escape" });
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
    await waitFor(() => expect(plus()).toHaveFocus());
    expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
  });
});

const row = (change: Partial<SpaceFileUploadRow>): SpaceFileUploadRow => ({
  id: "up-0",
  fileName: "report.pdf",
  loaded: 0,
  total: 1000,
  status: "queued",
  error: null,
  ...change,
});

describe("UploadChips", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });

  it("draws nothing without rows", () => {
    const { container } = render(<UploadChips rows={[]} onDismiss={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("a waiting file shows its name and a cancel button, without progress", () => {
    const onDismiss = vi.fn();
    render(<UploadChips rows={[row({ id: "up-3" })]} onDismiss={onDismiss} />);
    expect(screen.getByText("report.pdf")).toBeInTheDocument();
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel uploading report.pdf" }));
    expect(onDismiss).toHaveBeenCalledWith("up-3");
  });

  it("an uploading file shows its progress and percent, and can be cancelled", () => {
    const onDismiss = vi.fn();
    render(<UploadChips rows={[row({ status: "uploading", loaded: 404, total: 1000 })]} onDismiss={onDismiss} />);
    expect(screen.getByRole("progressbar", { name: "report.pdf" })).toHaveAttribute("aria-valuenow", "40");
    expect(screen.getByText("40%")).toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Cancel uploading report.pdf" }));
    expect(onDismiss).toHaveBeenCalledWith("up-0");
  });

  it("a failed file says why and can be dismissed", () => {
    const onDismiss = vi.fn();
    render(<UploadChips rows={[row({ status: "failed", error: "The file is too large." })]} onDismiss={onDismiss} />);
    expect(screen.getByRole("alert")).toHaveTextContent("report.pdf: The file is too large.");
    expect(screen.queryByRole("progressbar")).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Cancel uploading report.pdf" })).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole("button", { name: "Dismiss: report.pdf" }));
    expect(onDismiss).toHaveBeenCalledWith("up-0");
  });
});
