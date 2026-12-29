import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { cleanup, fireEvent, render, screen, waitFor } from "@testing-library/react";
import { useState } from "react";
import "@/i18n";
import i18n from "@/i18n";
import { ApiFail } from "@/api/client";
import { DropdownMenu, DropdownMenuContent, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { NoteExportMenuItems } from "./NoteExportMenuItems";

const downloadMock = vi.fn();
vi.mock("@/lib/note-export", () => ({
  downloadNoteExport: (...args: unknown[]) => downloadMock(...args),
}));

const toastMock = vi.fn<(...args: unknown[]) => string>(() => "toast-1");
const dismissToastMock = vi.fn<(...args: unknown[]) => void>();
vi.mock("@/components/ui/toast", () => ({
  toast: (...args: unknown[]) => toastMock(...args),
  dismissToast: (...args: unknown[]) => dismissToastMock(...args),
}));

let widePointer = false;
vi.mock("@/lib/wide-pointer", () => ({
  useWidePointer: () => widePointer,
}));

let pluginFormats: Array<"pdf" | "docx"> = [];
vi.mock("@/api/exporter", () => ({
  useExportCapabilities: () => ({ data: { formats: pluginFormats } }),
}));

function Harness() {
  const [open, setOpen] = useState(true);
  const [expanded, setExpanded] = useState(false);
  return (
    <DropdownMenu open={open} onOpenChange={setOpen}>
      <DropdownMenuTrigger asChild>
        <button type="button">Menu</button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        onEscapeKeyDown={(e) => {
          if (expanded) {
            e.preventDefault();
            setExpanded(false);
          }
        }}
      >
        <NoteExportMenuItems
          noteId="n-1"
          noteTitle="My Note"
          expanded={expanded}
          onExpandedChange={setExpanded}
          onCloseMenu={() => {
            setOpen(false);
            setExpanded(false);
          }}
          onModeChange={() => {
            setOpen(false);
            setExpanded(false);
          }}
        />
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

describe("NoteExportMenuItems", () => {
  beforeEach(async () => {
    widePointer = false;
    pluginFormats = [];
    downloadMock.mockReset();
    toastMock.mockReset();
    toastMock.mockReturnValue("toast-1");
    dismissToastMock.mockReset();
    await i18n.changeLanguage("en");
  });

  afterEach(() => {
    cleanup();
  });

  it("expands in place on narrow/touch screens and triggers built-in exports without plugin items when unconfigured", async () => {
    downloadMock.mockResolvedValue(undefined);
    render(<Harness />);

    const exportTrigger = await screen.findByRole("menuitem", { name: "Export" });
    expect(screen.queryByRole("menuitem", { name: "Markdown (plain text)" })).toBeNull();

    fireEvent.click(exportTrigger);
    expect(screen.getByRole("menuitem", { name: "Markdown (plain text)" })).toBeInTheDocument();
    expect(screen.getByRole("menuitem", { name: "HTML (standalone)" })).toBeInTheDocument();
    expect(screen.queryByRole("menuitem", { name: "Word (.docx)" })).toBeNull();
    const zipItem = screen.getByRole("menuitem", { name: "Markdown (with attachments)" });

    fireEvent.click(zipItem);
    await waitFor(() => expect(downloadMock).toHaveBeenCalledWith("n-1", "My Note", "markdown-zip"));
    await waitFor(() => expect(dismissToastMock).toHaveBeenCalledWith("toast-1"));
  });

  it("dynamically appends plugin formats when exporter capabilities report them", async () => {
    pluginFormats = ["pdf", "docx"];
    downloadMock.mockResolvedValue(undefined);
    render(<Harness />);

    fireEvent.click(await screen.findByRole("menuitem", { name: "Export" }));
    const wordItem = screen.getByRole("menuitem", { name: "Word (.docx)" });
    expect(screen.getByRole("menuitem", { name: "PDF" })).toBeInTheDocument();

    fireEvent.click(wordItem);
    await waitFor(() => expect(downloadMock).toHaveBeenCalledWith("n-1", "My Note", "docx"));
  });

  it("shows a destructive toast with the translated error message when export fails", async () => {
    downloadMock.mockRejectedValue(new ApiFail(413, "export_too_large", "Too large"));
    render(<Harness />);

    fireEvent.click(await screen.findByRole("menuitem", { name: "Export" }));
    fireEvent.click(screen.getByRole("menuitem", { name: "Markdown (plain text)" }));

    await waitFor(() =>
      expect(toastMock).toHaveBeenCalledWith({
        title: "This note's attachments are too large to export in one archive.",
        variant: "destructive",
      }),
    );
  });
});
