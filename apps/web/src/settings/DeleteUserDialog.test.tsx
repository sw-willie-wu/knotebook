import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import type { AccountDeletionPreviewDto } from "@knotebook/shared";
import type { AdminUserDto } from "@/api/admin";
import { ApiFail } from "@/api/client";

const apiMock = vi.hoisted(() => vi.fn<(path: string, init?: { method?: string; body?: string }) => Promise<unknown>>());

const toastMock = vi.hoisted(() => vi.fn());

vi.mock("@/api/client", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/api/client")>()), api: apiMock }));
vi.mock("@/components/ui/toast", async (importOriginal) => ({ ...(await importOriginal<typeof import("@/components/ui/toast")>()), toast: toastMock }));

const i18n = (await import("@/i18n")).default;
const { DeleteUserAction } = await import("./DeleteUserDialog");

let preview: AccountDeletionPreviewDto;
let deleteHandler: () => Promise<unknown>;
let previewFailure: ApiFail | null;
let queryClient: QueryClient;

function user(over: Partial<AdminUserDto>): AdminUserDto {
  return {
    id: "u", email: "u@example.com", handle: "u", displayName: "U", isAdmin: false, disabledAt: null, createdAt: "2026-01-01T00:00:00.000Z",
    lastLoginAt: null, lastActiveAt: null, hasPassword: true, passwordResetExpiresAt: null, avatar: null,
    storage: { planId: "p", planName: "Basic", usedBytes: 0, quotaBytes: null, contentBytes: 0 }, ...over,
  };
}

const target = user({ id: "t", email: "bob@example.com", handle: "bob", displayName: "Bob", disabledAt: "2026-01-02T00:00:00.000Z" });

const PURGE_AT = "2026-03-15T12:00:00.000Z";

function basePreview(over: Partial<AccountDeletionPreviewDto> = {}): AccountDeletionPreviewDto {
  return {
    user: { id: "t", email: target.email, handle: "bob", displayName: "Bob", disabled: true },
    topFolderName: "Bob",
    notes: [
      { id: "n1", title: "Alpha", folderId: null, trashed: false, purgeAt: null, sharedWith: 2, publicLink: true, uploadBytes: 2048, referencedBy: 3 },
      { id: "n2", title: "Beta", folderId: null, trashed: true, purgeAt: PURGE_AT, sharedWith: 0, publicLink: false, uploadBytes: 0, referencedBy: 0 },
      { id: "n3", title: "Gamma", folderId: null, trashed: false, purgeAt: null, sharedWith: 0, publicLink: false, uploadBytes: 0, referencedBy: 0 },
    ],
    folders: [],
    library: [],
    anonymised: { comments: 4, aiEdits: 0, referenceEvents: 1 },
    removed: { sharedWithUser: 1, groups: [{ id: "g1", name: "Team" }], apiTokens: 3, aiConversations: 0, aiActions: 0, favorites: 0, tags: 2 },
    soleAdminGroups: [],
    room: { callerUsedBytes: 0, callerQuotaBytes: null },
    ...over,
  };
}

function renderDialog(row: AdminUserDto = target, inWindow = false) {
  queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <div role={inWindow ? "dialog" : "group"} aria-label="Users window">
        <h2>Users</h2>
        <DeleteUserAction row={row} onError={() => {}} />
      </div>
    </QueryClientProvider>,
  );
}

async function open() {
  renderDialog();
  fireEvent.click(screen.getByRole("button", { name: /Delete account for bob@example.com/ }));
  await screen.findByRole("button", { name: "Review deletion" });
  return screen.getByRole("dialog", { name: "Delete account" });
}

const radio = (group: RegExp, label: "Keep" | "Delete") => within(screen.getByRole("radiogroup", { name: group })).getByRole("radio", { name: label });
const click = (name: string | RegExp) => fireEvent.click(screen.getByRole("button", { name }));
const review = () => screen.getByRole("button", { name: "Review deletion" });
const deleteCalls = () => apiMock.mock.calls.filter(([, init]) => init?.method === "DELETE");
const previewCalls = () => apiMock.mock.calls.filter(([, init]) => init?.method === undefined);
const sentBody = (n = 0) => JSON.parse(deleteCalls()[n]![1]!.body!) as unknown;
const CONFIRM = "Delete account permanently";
const invalidatedKeys = (spy: { mock: { calls: unknown[][] } }) => spy.mock.calls.map(([filter]) => JSON.stringify((filter as { queryKey: unknown }).queryKey));

async function confirmDialog() {
  click("Review deletion");
  return screen.findByRole("dialog", { name: "Delete Bob permanently?" });
}

describe("DeleteUserAction (#73)", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
    apiMock.mockReset();
    toastMock.mockReset();
    preview = basePreview();
    previewFailure = null;
    deleteHandler = () => Promise.resolve(undefined);
    apiMock.mockImplementation((_path, init) => {
      if (init?.method === "DELETE") return deleteHandler();
      return previewFailure ? Promise.reject(previewFailure) : Promise.resolve(structuredClone(preview));
    });
  });

  it("an enabled account can't be deleted: the button is soft-disabled with the reason and opens nothing", () => {
    renderDialog(user({ id: "x", email: "on@example.com" }));
    const button = screen.getByRole("button", { name: /Delete account for on@example.com/ });
    expect(button).toHaveAttribute("aria-disabled", "true");
    expect(button).toHaveAttribute("title", "Disable the account first, then delete it.");
    fireEvent.click(button);
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(apiMock).not.toHaveBeenCalled();
  });

  it("names the folder the kept items go to, has no recipient picker, and says what stays and what goes", async () => {
    await open();
    expect(screen.getByText("Kept notes and folders move to your notes, into a new folder named “Bob”; kept notes that are in the trash go to your trash and keep their date. Kept library items move to your library.")).toBeInTheDocument();
    expect(screen.queryByRole("combobox")).toBeNull();
    expect(screen.getByText("These stay on other people's notes, without an author: 4 comments and 1 reference change.")).toBeInTheDocument();
    expect(
      screen.getByText("Also removed: access to 1 shared note, 1 group membership, 3 API tokens, 2 tags, and sign-ins and open editing connections. Group notes stay."),
    ).toBeInTheDocument();
  });

  it("every note is listed with what the admin needs to decide: trash date, shares, public link, references, attachments", async () => {
    await open();
    expect(screen.getByText("Alpha").closest("li")).toHaveTextContent("Shared with 2 people · Public link will be turned off · Referenced by 3 other notes · 2 KB");
    expect(screen.getByText("Beta").closest("li")).toHaveTextContent(`In the trash, removed for good on ${new Date(PURGE_AT).toLocaleDateString("en")}`);
    expect(screen.getByText("Gamma").closest("li")).not.toHaveTextContent("Shared");
  });

  it("a note row names the folder it is in, and a row's radiogroup is described by its details so rows with one title can be told apart", async () => {
    preview = basePreview({
      notes: [
        { ...basePreview().notes[0]!, id: "a", title: "Same", folderId: "f1", sharedWith: 0, publicLink: false, referencedBy: 0, uploadBytes: 0 },
        { ...basePreview().notes[2]!, id: "b", title: "Same", folderId: null },
      ],
      folders: [{ id: "f1", parentId: null, name: "Work", noteCount: 1 }],
    });
    await open();
    const groups = screen.getAllByRole("radiogroup", { name: "What to do with Same" });
    expect(groups).toHaveLength(2);
    const described = groups.map((g) => g.getAttribute("aria-describedby"));
    expect(described[0]).not.toBeNull();
    expect(document.getElementById(described[0]!)).toHaveTextContent("In the folder “Work”");
    expect(described[1]).toBeNull();
  });

  it("a trashed note without a purge date (unlimited retention) says only that it is in the trash", async () => {
    preview = basePreview({ notes: [{ ...basePreview().notes[1]!, purgeAt: null }] });
    await open();
    expect(screen.getByText("Beta").closest("li")).toHaveTextContent("In the trash");
    expect(screen.getByText("Beta").closest("li")).not.toHaveTextContent("removed for good");
  });

  it("review stays disabled until all three lists are decided; bulk buttons decide a list, one row can still be changed", async () => {
    preview = basePreview({
      folders: [{ id: "f1", parentId: null, name: "Work", noteCount: 2 }],
      library: [{ id: "l1", kind: "link", name: "Docs", url: "https://example.org/docs", size: null, referencedBy: 0, referencedByOwn: 0 }],
    });
    await open();
    expect(review()).toBeDisabled();
    expect(screen.getByText("0 to keep, 0 to delete, 3 undecided")).toBeInTheDocument();

    click("Keep all notes");
    expect(screen.getByText("3 to keep, 0 to delete, 0 undecided")).toBeInTheDocument();
    expect(review()).toBeDisabled();
    click("Delete all folders");
    expect(review()).toBeDisabled();
    click("Keep all library items");
    expect(review()).toBeEnabled();

    fireEvent.click(radio(/Beta/, "Delete"));
    expect(screen.getByText("2 to keep, 1 to delete, 0 undecided")).toBeInTheDocument();
    expect(radio(/Beta/, "Delete")).toHaveAttribute("aria-checked", "true");
    expect(radio(/Beta/, "Keep")).toHaveAttribute("aria-checked", "false");
    expect(radio(/Alpha/, "Keep")).toHaveAttribute("aria-checked", "true");
    click("Delete all notes");
    expect(screen.getByText("0 to keep, 3 to delete, 0 undecided")).toBeInTheDocument();
  });

  it("sends explicit keep and delete id lists for a mixed choice, in the preview's order, and summarises them in the confirmation", async () => {
    preview = basePreview({
      folders: [
        { id: "f1", parentId: null, name: "Work", noteCount: 2 },
        { id: "f2", parentId: "f1", name: "Plans", noteCount: 0 },
      ],
      library: [
        { id: "l1", kind: "file", name: "a.pdf", url: null, size: 100, referencedBy: 0, referencedByOwn: 0 },
        { id: "l2", kind: "link", name: "Docs", url: "https://example.org/docs", size: null, referencedBy: 0, referencedByOwn: 0 },
        { id: "l3", kind: "file", name: "b.pdf", url: null, size: 50, referencedBy: 0, referencedByOwn: 0 },
      ],
    });
    await open();
    click("Keep all notes");
    fireEvent.click(radio(/Beta/, "Delete"));
    fireEvent.click(radio(/folder Work/, "Keep"));
    fireEvent.click(radio(/folder Plans/, "Delete"));
    click("Delete all library items");
    fireEvent.click(radio(/Docs/, "Keep"));
    const dialog = await confirmDialog();
    expect(within(dialog).getByText("Moved to your notes, into the folder “Bob”: 2 notes and 1 folder.")).toBeInTheDocument();
    expect(within(dialog).getByText("Moved to your library: 1 library item.")).toBeInTheDocument();
    expect(within(dialog).getByText("Deleted permanently: 1 note, 1 folder, and 2 library items.")).toBeInTheDocument();
    expect(deleteCalls()).toHaveLength(0);
    fireEvent.click(within(dialog).getByRole("button", { name: CONFIRM }));
    await waitFor(() => expect(deleteCalls()).toHaveLength(1));
    expect(deleteCalls()[0]![0]).toBe("/api/admin/users/t");
    expect(sentBody()).toEqual({
      notes: { keep: ["n1", "n3"], delete: ["n2"] },
      folders: { keep: ["f1"], delete: ["f2"] },
      library: { keep: ["l2"], delete: ["l1", "l3"] },
    });
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("an account that owns nothing can be deleted with empty lists", async () => {
    preview = basePreview({ notes: [] });
    await open();
    expect(screen.getByText("This account owns no notes.")).toBeInTheDocument();
    expect(review()).toBeEnabled();
    const dialog = await confirmDialog();
    expect(within(dialog).getByText("Nothing is kept.")).toBeInTheDocument();
    fireEvent.click(within(dialog).getByRole("button", { name: CONFIRM }));
    await waitFor(() => expect(deleteCalls()).toHaveLength(1));
    expect(sentBody()).toEqual({ notes: { keep: [], delete: [] }, folders: { keep: [], delete: [] }, library: { keep: [], delete: [] } });
  });

  it("library rows: a file with no name gets a placeholder, a link shows its address, both kinds of reference are listed", async () => {
    preview = basePreview({
      notes: [],
      library: [
        { id: "l1", kind: "file", name: "", url: null, size: 4096, referencedBy: 2, referencedByOwn: 1 },
        { id: "l2", kind: "link", name: "", url: "https://example.org/x", size: null, referencedBy: 0, referencedByOwn: 0 },
      ],
    });
    await open();
    const file = screen.getByText("Unnamed file").closest("li")!;
    expect(file).toHaveTextContent("4 KB");
    expect(file).toHaveTextContent("Referenced by 2 other notes");
    expect(file).toHaveTextContent("Referenced by 1 of this account's notes; deleting the item removes that reference");
    expect(radio(/Unnamed file/, "Keep")).toBeInTheDocument();
    const link = screen.getByText("https://example.org/x").closest("li")!;
    expect(link).not.toHaveTextContent("Referenced");
    expect(radio(/https:\/\/example.org\/x/, "Delete")).toBeInTheDocument();
  });

  it("folders are listed as a tree and their note counts are singular or plural", async () => {
    preview = basePreview({
      notes: [],
      folders: [
        { id: "f2", parentId: "f1", name: "Plans", noteCount: 1 },
        { id: "f1", parentId: null, name: "Work", noteCount: 2 },
      ],
    });
    await open();
    const items = within(screen.getByRole("region", { name: "Folders owned by this account" })).getAllByRole("listitem");
    expect(items.map((li) => li.querySelector("p")!.textContent)).toEqual(["Work", "Plans"]);
    expect(items[0]).toHaveTextContent("2 notes, trashed ones included");
    expect(items[1]).toHaveTextContent("1 note, trashed ones included");
    expect(screen.getByText(/A kept folder inside a deleted one moves to the top of the new folder\./)).toBeInTheDocument();
  });

  describe("storage warning", () => {
    const GB = 1024 ** 3;
    const withAttachments = (room: AccountDeletionPreviewDto["room"]) =>
      basePreview({
        notes: [
          { ...basePreview().notes[0]!, uploadBytes: 3 * GB },
          { ...basePreview().notes[1]!, uploadBytes: 1 * GB },
        ],
        library: [{ id: "l1", kind: "file", name: "big.bin", url: null, size: 2 * GB, referencedBy: 0, referencedByOwn: 0 }],
        room,
      });
    const line = () => screen.queryByRole("status");

    it("counts the kept rows only and follows each Keep to Delete change", async () => {
      preview = withAttachments({ callerUsedBytes: 5 * GB, callerQuotaBytes: 8 * GB });
      await open();
      expect(line()).toBeNull();
      click("Keep all notes");
      // 5 used + 3 + 1 incoming = 9 against 8; the undecided library file is not counted.
      expect(line()).toHaveTextContent("over its limit by 1 GB (4 GB coming in, 3 GB free now)");
      click("Keep all library items");
      expect(line()).toHaveTextContent("over its limit by 3 GB (6 GB coming in, 3 GB free now)");
      fireEvent.click(radio(/Beta/, "Delete"));
      expect(line()).toHaveTextContent("over its limit by 2 GB (5 GB coming in, 3 GB free now)");
      fireEvent.click(radio(/Alpha/, "Delete"));
      expect(line()).toBeNull();
    });

    it("disappears when the result fits, and never blocks Review", async () => {
      preview = withAttachments({ callerUsedBytes: 5 * GB, callerQuotaBytes: 8 * GB });
      await open();
      click("Keep all notes");
      click("Keep all library items");
      expect(line()).not.toBeNull();
      expect(review()).toBeEnabled();
      click("Delete all library items");
      expect(line()).toHaveTextContent("over its limit by 1 GB");
      expect(review()).toBeEnabled();
    });

    it("says already over when the admin starts over the limit", async () => {
      preview = withAttachments({ callerUsedBytes: 9 * GB, callerQuotaBytes: 8 * GB });
      await open();
      click("Keep all notes");
      click("Keep all library items");
      expect(line()).toHaveTextContent("over its limit by 7 GB (6 GB coming in, 0 B (already over) free now)");
      expect(review()).toBeEnabled();
    });

    it("is not shown on an unlimited plan", async () => {
      preview = withAttachments({ callerUsedBytes: 100 * GB, callerQuotaBytes: null });
      await open();
      click("Keep all notes");
      click("Keep all library items");
      expect(line()).toBeNull();
    });

    it("is not shown when nothing comes in, even if the admin is over the limit already", async () => {
      preview = withAttachments({ callerUsedBytes: 9 * GB, callerQuotaBytes: 8 * GB });
      await open();
      click("Delete all notes");
      click("Delete all library items");
      expect(line()).toBeNull();
    });
  });

  it("a group the person alone administers is shown as the reason, and the review stays disabled even when everything is decided", async () => {
    preview = basePreview({ soleAdminGroups: [{ id: "g", name: "Team" }] });
    await open();
    click("Keep all notes");
    expect(screen.getByRole("alert")).toHaveTextContent("only admin of “Team”");
    expect(review()).toBeDisabled();
  });

  describe("confirmation", () => {
    it("starts on Cancel and the confirm button is red; Esc closes it without a request and keeps the choices", async () => {
      await open();
      click("Keep all notes");
      fireEvent.click(radio(/Beta/, "Delete"));
      const dialog = await confirmDialog();
      expect(within(dialog).getByText("Moved to your notes, into the folder “Bob”: 2 notes.")).toBeInTheDocument();
      expect(within(dialog).getByText("Deleted permanently: 1 note.")).toBeInTheDocument();
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toHaveFocus();
      expect(within(dialog).getByRole("button", { name: CONFIRM })).toHaveClass("bg-destructive");

      fireEvent.keyDown(dialog, { key: "Escape" });
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete Bob permanently?" })).toBeNull());
      expect(deleteCalls()).toHaveLength(0);
      expect(screen.getByRole("dialog", { name: "Delete account" })).toBeInTheDocument();
      expect(radio(/Beta/, "Delete")).toHaveAttribute("aria-checked", "true");
      expect(review()).toBeEnabled();
    });

    it("kept trashed notes are listed apart: they stay in the trash with their date", async () => {
      await open();
      click("Keep all notes");
      const dialog = await confirmDialog();
      expect(within(dialog).getByText("Moved to your notes, into the folder “Bob”: 2 notes.")).toBeInTheDocument();
      expect(within(dialog).getByText(/^Moved to your trash, each still removed for good on its date unless you restore it .*: 1 note\.$/)).toBeInTheDocument();
    });

    it("while the request runs, Esc, Cancel and the close button do nothing and the confirm button says so", async () => {
      let finish!: () => void;
      deleteHandler = () => new Promise((resolve) => { finish = () => resolve(undefined); });
      await open();
      click("Delete all notes");
      const dialog = await confirmDialog();
      fireEvent.click(within(dialog).getByRole("button", { name: CONFIRM }));
      await waitFor(() => expect(within(dialog).getByRole("button", { name: "Deleting…" })).toBeDisabled());
      expect(within(dialog).getByRole("button", { name: "Cancel" })).toBeDisabled();
      expect(within(dialog).getByRole("button", { name: "Close" })).toBeDisabled();
      fireEvent.keyDown(dialog, { key: "Escape" });
      expect(screen.getByRole("dialog", { name: "Delete Bob permanently?" })).toBeInTheDocument();
      expect(deleteCalls()).toHaveLength(1);
      finish();
      await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    });
  });

  describe("after the account is deleted", () => {
    it("announces it, refreshes the lists the deletion changed, and puts focus on the window heading", async () => {
      renderDialog(target, true);
      const trigger = screen.getByRole("button", { name: /Delete account for bob@example.com/ });
      trigger.focus();
      fireEvent.click(trigger);
      await screen.findByRole("button", { name: "Review deletion" });
      click("Delete all notes");
      const invalidate = vi.spyOn(queryClient, "invalidateQueries");
      fireEvent.click(within(await confirmDialog()).getByRole("button", { name: CONFIRM }));
      await waitFor(() => expect(toastMock).toHaveBeenCalledWith({ title: "Account deleted: Bob." }));
      expect(invalidatedKeys(invalidate)).toEqual(
        expect.arrayContaining(["notes", "folders", "trash", "space-items", "groups", "favorites", "admin,storage-plans", "admin,users"].map((k) => JSON.stringify(k.split(",")))),
      );
      await waitFor(() => expect(screen.getByRole("heading", { name: "Users" })).toHaveFocus());
    });
  });

  describe("when the delete request fails", () => {
    it("409 deletion_preview_stale refetches, keeps the choices for items still there, leaves new ones undecided and says why", async () => {
      deleteHandler = () => Promise.reject(new ApiFail(409, "deletion_preview_stale", "x"));
      await open();
      click("Keep all notes");
      fireEvent.click(radio(/Beta/, "Delete"));
      const dialog = await confirmDialog();
      // Gamma is gone (purged) and Delta is new when the list is read again.
      preview = basePreview({ notes: [basePreview().notes[0]!, basePreview().notes[1]!, { ...basePreview().notes[2]!, id: "n4", title: "Delta" }] });
      fireEvent.click(within(dialog).getByRole("button", { name: CONFIRM }));

      await waitFor(() => expect(previewCalls()).toHaveLength(2));
      expect(await screen.findByText("Delta")).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete Bob permanently?" })).toBeNull());
      expect(screen.queryByText("Gamma")).toBeNull();
      expect(screen.getByRole("alert")).toHaveTextContent("What the account owns changed. Review the list again.");
      expect(radio(/Alpha/, "Keep")).toHaveAttribute("aria-checked", "true");
      expect(radio(/Beta/, "Delete")).toHaveAttribute("aria-checked", "true");
      expect(radio(/Delta/, "Keep")).toHaveAttribute("aria-checked", "false");
      expect(radio(/Delta/, "Delete")).toHaveAttribute("aria-checked", "false");
      expect(screen.getByText("1 to keep, 1 to delete, 1 undecided")).toBeInTheDocument();
      expect(review()).toBeDisabled();

      deleteHandler = () => Promise.resolve(undefined);
      fireEvent.click(radio(/Delta/, "Delete"));
      fireEvent.click(within(await confirmDialog()).getByRole("button", { name: CONFIRM }));
      await waitFor(() => expect(deleteCalls()).toHaveLength(2));
      expect(sentBody(1)).toMatchObject({ notes: { keep: ["n1"], delete: ["n2", "n4"] } });
    });

    it("409 server_busy refetches and keeps the choices too", async () => {
      deleteHandler = () => Promise.reject(new ApiFail(409, "server_busy", "x"));
      await open();
      click("Keep all notes");
      fireEvent.click(within(await confirmDialog()).getByRole("button", { name: CONFIRM }));
      await waitFor(() => expect(previewCalls()).toHaveLength(2));
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("The server is busy. Please try again shortly."));
      expect(radio(/Alpha/, "Keep")).toHaveAttribute("aria-checked", "true");
      await waitFor(() => expect(review()).toBeEnabled());
    });

    it("another refusal keeps the choices and shows its reason without refetching", async () => {
      deleteHandler = () => Promise.reject(new ApiFail(400, "invalid_body", "x"));
      await open();
      click("Keep all notes");
      fireEvent.click(within(await confirmDialog()).getByRole("button", { name: CONFIRM }));
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("The account wasn't deleted:"));
      expect(previewCalls()).toHaveLength(1);
      expect(review()).toBeEnabled();
    });

    it("a 413 says the account was not deleted because the request was too large, and does not refetch", async () => {
      deleteHandler = () => Promise.reject(new ApiFail(413, "content_too_large", "x"));
      await open();
      click("Keep all notes");
      fireEvent.click(within(await confirmDialog()).getByRole("button", { name: CONFIRM }));
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("The account wasn't deleted: it owns too many items to list in one request."));
      expect(screen.getByRole("alert")).not.toHaveTextContent("may already be deleted");
      expect(previewCalls()).toHaveLength(1);
    });

    it("a 404 says the account may already be gone and refreshes the users list", async () => {
      deleteHandler = () => Promise.reject(new ApiFail(404, "not_found", "x"));
      await open();
      click("Keep all notes");
      const invalidate = vi.spyOn(queryClient, "invalidateQueries");
      fireEvent.click(within(await confirmDialog()).getByRole("button", { name: CONFIRM }));
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("The account may already be deleted."));
      expect(invalidatedKeys(invalidate)).toContain(JSON.stringify(["admin", "users"]));
    });

    it("a 5xx whose refetch still answers 200 says the outcome is unknown, never that the account wasn't deleted, and refreshes lists", async () => {
      deleteHandler = () => Promise.reject(new ApiFail(504, "internal", "x"));
      await open();
      click("Keep all notes");
      const invalidate = vi.spyOn(queryClient, "invalidateQueries");
      fireEvent.click(within(await confirmDialog()).getByRole("button", { name: CONFIRM }));
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("the account may or may not have been deleted"));
      expect(screen.getByRole("alert")).not.toHaveTextContent("wasn't deleted");
      await waitFor(() => expect(previewCalls().length).toBeGreaterThanOrEqual(2));
      expect(invalidatedKeys(invalidate)).toEqual(expect.arrayContaining([JSON.stringify(["notes"]), JSON.stringify(["folders"]), JSON.stringify(["admin", "users"])]));
    });

    it("a refusal because a group has no other admin refetches, names the group and leaves Review disabled", async () => {
      deleteHandler = () => {
        preview = basePreview({ soleAdminGroups: [{ id: "g", name: "Team" }] });
        return Promise.reject(new ApiFail(409, "sole_group_admin", "x"));
      };
      await open();
      click("Keep all notes");
      fireEvent.click(within(await confirmDialog()).getByRole("button", { name: CONFIRM }));
      await waitFor(() => expect(previewCalls()).toHaveLength(2));
      await waitFor(() => expect(screen.getAllByRole("alert").map((a) => a.textContent).join(" ")).toContain("only admin of “Team”"));
      await waitFor(() => expect(review()).toBeDisabled());
    });

    it("a refusal because the account was enabled again refreshes the users list and shows the reason", async () => {
      deleteHandler = () => Promise.reject(new ApiFail(409, "user_not_disabled", "x"));
      await open();
      click("Keep all notes");
      const invalidate = vi.spyOn(queryClient, "invalidateQueries");
      fireEvent.click(within(await confirmDialog()).getByRole("button", { name: CONFIRM }));
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("The account wasn't deleted:"));
      expect(invalidatedKeys(invalidate)).toContain(JSON.stringify(["admin", "users"]));
    });

    it("Review is disabled and says so while the list reloads after a stale refusal", async () => {
      deleteHandler = () => Promise.reject(new ApiFail(409, "deletion_preview_stale", "x"));
      await open();
      click("Keep all notes");
      const dialog = await confirmDialog();
      let release!: () => void;
      const held = new Promise<void>((resolve) => { release = resolve; });
      apiMock.mockImplementation(async (_path, init) => {
        if (init?.method === "DELETE") return deleteHandler();
        await held;
        return structuredClone(preview);
      });
      fireEvent.click(within(dialog).getByRole("button", { name: CONFIRM }));
      const updating = await screen.findByRole("button", { name: "Updating the list…" });
      expect(updating).toBeDisabled();
      release();
      await waitFor(() => expect(review()).toBeEnabled());
    });

    it("after a gateway timeout whose refetch answers 404 the dialog says the account may already be gone", async () => {
      deleteHandler = () => {
        previewFailure = new ApiFail(404, "not_found", "x");
        return Promise.reject(new ApiFail(504, "internal", "x"));
      };
      await open();
      click("Keep all notes");
      fireEvent.click(within(await confirmDialog()).getByRole("button", { name: CONFIRM }));
      await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent("The account may already be deleted."));
      expect(screen.queryByRole("button", { name: "Review deletion" })).toBeNull();
      expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    });
  });

  it("a preview that fails to load shows the reason and a Cancel button", async () => {
    previewFailure = new ApiFail(409, "user_not_disabled", "x");
    renderDialog();
    fireEvent.click(screen.getByRole("button", { name: /Delete account for bob@example.com/ }));
    expect(await screen.findByRole("alert")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Cancel" })).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: "Review deletion" })).toBeNull();
  });

  it("in Traditional Chinese the file library is 空間資料庫 and never 檔案庫", async () => {
    await i18n.changeLanguage("zh-TW");
    preview = basePreview({
      notes: [],
      library: [{ id: "l1", kind: "file", name: "a.pdf", url: null, size: 10, referencedBy: 1, referencedByOwn: 0 }],
    });
    renderDialog();
    fireEvent.click(screen.getByRole("button", { name: /刪除 bob@example.com 的帳號/ }));
    const dialog = await screen.findByRole("dialog");
    await within(dialog).findByText("a.pdf");
    expect(dialog.textContent).toContain("空間資料庫");
    expect(dialog.textContent).not.toContain("檔案庫");
    expect(dialog.textContent).toContain("名為「Bob」的新資料夾");
    fireEvent.click(within(dialog).getByRole("button", { name: "保留全部空間資料庫項目" }));
    fireEvent.click(within(dialog).getByRole("button", { name: "檢視刪除內容" }));
    const confirmation = await screen.findByRole("dialog", { name: "永久刪除 Bob？" });
    expect(confirmation.textContent).toContain("移到你的空間資料庫：1 個空間資料庫項目");
  });
});
