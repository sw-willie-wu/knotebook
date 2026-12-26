import { beforeEach, describe, expect, it, vi } from "vitest";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import i18n from "@/i18n";
import { chooseOption } from "@/test/ui-select";
import type { AdminUserDto, DeletionPreviewDto } from "@/api/admin";
import { ApiFail } from "@/api/client";
import { DeleteUserAction } from "./DeleteUserDialog";

const mutateAsync = vi.fn();
let preview: DeletionPreviewDto;
const users: AdminUserDto[] = [];

vi.mock("@/api/admin", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/api/admin")>()),
  useAdminUsers: () => ({ data: users }),
  useDeletionPreview: () => ({ isPending: false, isError: false, data: preview }),
  useDeleteAdminUser: () => ({ mutateAsync, isPending: false }),
}));

function user(over: Partial<AdminUserDto>): AdminUserDto {
  return {
    id: "u", email: "u@example.com", handle: "u", displayName: "U", isAdmin: false, disabledAt: null, createdAt: "2026-01-01T00:00:00.000Z",
    lastLoginAt: null, lastActiveAt: null, hasPassword: true, passwordResetExpiresAt: null, avatar: null,
    storage: { planId: "p", planName: "Basic", usedBytes: 0, quotaBytes: null, contentBytes: 0 }, ...over,
  };
}

const target = user({ id: "t", email: "gone@example.com", handle: "gone", displayName: "Gone", disabledAt: "2026-01-02T00:00:00.000Z" });
const recipient = user({ id: "r", email: "keep@example.com", handle: "keep", displayName: "Keeper" });
const disabledOther = user({ id: "d", email: "off@example.com", handle: "off", displayName: "Off", disabledAt: "2026-01-02T00:00:00.000Z" });

function basePreview(over: Partial<DeletionPreviewDto> = {}): DeletionPreviewDto {
  return {
    user: { id: "t", email: target.email, handle: "gone", displayName: "Gone", disabled: true },
    notes: [
      { id: "n1", title: "Alpha", folderId: null, trashed: false, sharedWith: 2, uploadBytes: 2048 },
      { id: "n2", title: "Beta", folderId: null, trashed: true, sharedWith: 0, uploadBytes: 0 },
      { id: "n3", title: "Gamma", folderId: null, trashed: false, sharedWith: 0, uploadBytes: 0 },
    ],
    folders: [],
    library: { files: 0, links: 0, bytes: 0 },
    cleanup: { sharedWithUser: 1, groups: 2, apiTokens: 3 },
    soleAdminGroups: [],
    ...over,
  };
}

async function open() {
  render(<DeleteUserAction row={target} onError={() => {}} />);
  fireEvent.click(screen.getByRole("button", { name: /Delete account for gone@example.com/ }));
  return screen.findByRole("dialog");
}

const pickRecipient = () => chooseOption(screen.getByRole("combobox", { name: "Transfer to" }), "Keeper (@keep)");
const radio = (name: RegExp, label: string) => within(screen.getByRole("radiogroup", { name })).getByRole("radio", { name: label });

describe("DeleteUserAction (#73)", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    mutateAsync.mockReset();
    mutateAsync.mockResolvedValue(undefined);
    users.splice(0, users.length, target, recipient, disabledOther);
    preview = basePreview();
  });

  it("an enabled account can't be deleted: the button is soft-disabled with the reason and opens nothing", () => {
    render(<DeleteUserAction row={user({ id: "x", email: "on@example.com" })} onError={() => {}} />);
    const button = screen.getByRole("button", { name: /Delete account for on@example.com/ });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAttribute("title", "Disable the account first, then delete it.");
    fireEvent.click(button);
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("lists only other enabled accounts as recipients", async () => {
    await open();
    fireEvent.click(screen.getByRole("combobox", { name: "Transfer to" }));
    const options = screen.getAllByRole("option").map((o) => o.textContent);
    expect(options).toEqual(["Keeper (@keep)"]);
  });

  it("review stays disabled until every note has a decision; a batch pick decides all, then one row can be overridden", async () => {
    await open();
    const review = screen.getByRole("button", { name: "Review deletion" });
    expect(review).toBeDisabled();
    expect(screen.getByText("0 to transfer, 0 to delete, 3 undecided")).toBeInTheDocument();
    // Transfer needs a recipient first.
    expect(screen.getByRole("button", { name: "Transfer all" })).toBeDisabled();
    expect(radio(/Alpha/, "Transfer")).toBeDisabled();

    await pickRecipient();
    fireEvent.click(screen.getByRole("button", { name: /Transfer all → Keeper/ }));
    expect(screen.getByText("3 to transfer, 0 to delete, 0 undecided")).toBeInTheDocument();
    expect(review).toBeEnabled();
    fireEvent.click(radio(/Beta/, "Delete"));
    expect(screen.getByText("2 to transfer, 1 to delete, 0 undecided")).toBeInTheDocument();
    expect(radio(/Beta/, "Delete")).toHaveAttribute("aria-checked", "true");
    expect(radio(/Alpha/, "Transfer")).toHaveAttribute("aria-checked", "true");
  });

  it("sends the majority as the default plus the exceptions as overrides, after a second confirmation", async () => {
    await open();
    await pickRecipient();
    fireEvent.click(screen.getByRole("button", { name: /Transfer all/ }));
    fireEvent.click(radio(/Beta/, "Delete"));
    fireEvent.click(screen.getByRole("button", { name: "Review deletion" }));
    expect(screen.getByText("2 notes and 0 folders move to Keeper.")).toBeInTheDocument();
    expect(screen.getByText(/1 notes are deleted permanently/)).toBeInTheDocument();
    expect(mutateAsync).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole("button", { name: "Delete account permanently" }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalledTimes(1));
    expect(mutateAsync).toHaveBeenCalledWith({
      userId: "t",
      body: { transferTo: "r", notes: { default: "transfer", overrides: { n2: "delete" } }, folders: { default: "transfer", overrides: {} }, library: "transfer" },
    });
  });

  it("deleting everything needs no recipient and sends transferTo null", async () => {
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Delete all" }));
    fireEvent.click(screen.getByRole("button", { name: "Review deletion" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete account permanently" }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalled());
    expect(mutateAsync.mock.calls[0]![0].body).toMatchObject({ transferTo: null, notes: { default: "delete", overrides: {} } });
  });

  it("folders and the library are decided too; the library defaults to transfer and a kept folder needs the recipient", async () => {
    preview = basePreview({
      notes: [],
      folders: [
        { id: "f1", parentId: null, name: "Work", noteCount: 2 },
        { id: "f2", parentId: "f1", name: "Sub", noteCount: 0 },
      ],
      library: { files: 2, links: 3, bytes: 4096 },
    });
    await open();
    expect(screen.getByText("This account owns no notes.")).toBeInTheDocument();
    const review = screen.getByRole("button", { name: "Review deletion" });
    // Library defaults to transfer, so a recipient is already required.
    expect(review).toBeDisabled();
    fireEvent.click(radio(/library/i, "Delete"));
    expect(review).toBeDisabled();
    fireEvent.click(screen.getByRole("button", { name: "Delete all" }));
    expect(review).toBeEnabled();
    fireEvent.click(review);
    fireEvent.click(screen.getByRole("button", { name: "Delete account permanently" }));
    await waitFor(() => expect(mutateAsync).toHaveBeenCalled());
    expect(mutateAsync.mock.calls[0]![0].body).toEqual({
      transferTo: null,
      notes: { default: "delete", overrides: {} },
      folders: { default: "delete", overrides: {} },
      library: "delete",
    });
  });

  it("a group the person alone administers blocks the review", async () => {
    preview = basePreview({ soleAdminGroups: [{ id: "g", name: "Team" }] });
    await open();
    await pickRecipient();
    fireEvent.click(screen.getByRole("button", { name: /Transfer all/ }));
    expect(screen.getByRole("alert")).toHaveTextContent("“Team”");
    expect(screen.getByRole("button", { name: "Review deletion" })).toBeDisabled();
  });

  it("a server refusal returns to the decisions with the reason and keeps them", async () => {
    mutateAsync.mockRejectedValueOnce(new ApiFail(409, "sole_group_admin", "x"));
    await open();
    fireEvent.click(screen.getByRole("button", { name: "Delete all" }));
    fireEvent.click(screen.getByRole("button", { name: "Review deletion" }));
    fireEvent.click(screen.getByRole("button", { name: "Delete account permanently" }));
    await waitFor(() => expect(screen.getByRole("alert")).toBeInTheDocument());
    expect(screen.getByRole("button", { name: "Review deletion" })).toBeEnabled();
  });
});
