import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, cleanup, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { formatBytes, type AvatarCandidateDto, type AvatarListDto, type IdentityDto, type UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { resetFiller } from "@/avatars/display-filler";
import { dismissAllToasts, Toaster } from "@/components/ui/toast";
import { settle } from "@/test/outside-click";
import { AvatarSection } from "./AvatarSection";

// Background regeneration decode and encode (jsdom has no canvas): replaced with fixed fakes.
vi.mock("@/avatars/encode", () => ({
  decodeImage: async () => ({ width: 600, height: 400, close: () => undefined }),
  renderDisplay: async () => new Blob([new Uint8Array([1, 2, 3])], { type: "image/webp" }),
}));

// The crop dialog has its own tests (AvatarCropDialog.test.tsx); this only checks when and with which source it opens.
vi.mock("./AvatarCropDialog", () => ({
  AvatarCropDialog: ({ source, onOpenChange }: { source: { kind: string; file?: File; candidate?: { id: string } }; onOpenChange: (open: boolean) => void }) => (
    <div role="dialog" aria-label="Adjust picture" data-kind={source.kind} data-name={source.file?.name ?? source.candidate?.id}>
      <button type="button" onClick={() => onOpenChange(false)}>
        close-stub
      </button>
    </div>
  ),
}));

const ID_A = "0f8fad5b-d9cb-469f-a165-70867728950e";
const ID_B = "1a2b3c4d-d9cb-469f-a165-70867728950f";
const ID_C = "2b3c4d5e-d9cb-469f-a165-708677289510";

function candidate(id: string, over: Partial<AvatarCandidateDto> = {}): AvatarCandidateDto {
  return {
    id,
    source: "upload",
    providerName: null,
    avatar: { id, v: 1 },
    pending: false,
    current: false,
    crop: { x: 0, y: 0, size: 100 },
    originalWidth: 600,
    originalHeight: 400,
    originalSize: 3000,
    displaySize: 1000,
    createdAt: "2026-03-05T12:00:00.000Z",
    ...over,
  };
}

const USER: UserDto = {
  id: "u-alice",
  email: "alice@example.com",
  handle: "alice",
  displayName: "Alice",
  isAdmin: false,
  mustChangePassword: false,
  hasPassword: true,
  autoVersions: true,
  noteHeaderButtons: ["favorite", "width"],
  avatar: null,
};

const dateLabel = (iso: string) => new Date(iso).toLocaleString("en", { dateStyle: "medium", timeStyle: "medium" });

interface Call {
  method: string;
  url: string;
  body: unknown;
}

interface Options {
  list?: AvatarListDto;
  listStatus?: number;
  maxUploadBytes?: number;
  identities?: IdentityDto[];
  respond?: (call: Call) => Response | undefined;
}

function json(status: number, body?: unknown): Response {
  return new Response(body === undefined ? null : JSON.stringify(body), {
    status,
    headers: body === undefined ? {} : { "content-type": "application/json" },
  });
}

function setup(opts: Options = {}) {
  const list: AvatarListDto = opts.list ?? { candidates: [], auto: false, refreshable: [] };
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const call: Call = { method: (init?.method ?? "GET").toUpperCase(), url: String(input), body: init?.body };
      calls.push(call);
      const custom = opts.respond?.(call);
      if (custom) return custom;
      if (call.url === "/api/auth/me") return json(200, USER);
      if (call.url === "/api/auth/config") return json(200, { providers: [], maxUploadBytes: opts.maxUploadBytes });
      if (call.url === "/api/auth/avatars" && call.method === "GET") return json(opts.listStatus ?? 200, opts.listStatus === undefined ? list : { error: { code: "internal", message: "x" } });
      if (call.url === "/api/auth/identities") {
        return json(200, { identities: opts.identities ?? [], linkable: [], hasPassword: true, passwordLoginEnabled: true });
      }
      if (call.url === "/api/auth/avatar" && call.method === "PUT") return json(200, USER);
      if (call.url.startsWith("/api/auth/avatars/") && call.method === "DELETE") return json(204);
      throw new Error(`unexpected fetch: ${call.method} ${call.url}`);
    }),
  );
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  render(
    <QueryClientProvider client={queryClient}>
      <AvatarSection />
      <Toaster />
    </QueryClientProvider>,
  );
  return { calls, queryClient };
}

const mutations = (calls: Call[]) => calls.filter(c => c.method !== "GET");
const listCalls = (calls: Call[]) => calls.filter(c => c.method === "GET" && c.url === "/api/auth/avatars");

const THREE: AvatarListDto = {
  candidates: [
    candidate(ID_A, { current: true, createdAt: "2026-03-05T12:00:00.000Z" }),
    candidate(ID_B, { createdAt: "2026-02-05T12:00:00.000Z" }),
    candidate(ID_C, { createdAt: "2026-01-05T12:00:00.000Z" }),
  ],
  auto: false,
  refreshable: [],
};

const radios = () => within(screen.getByRole("radiogroup", { name: "Picture options" })).getAllByRole("radio");
async function ready() {
  await screen.findByRole("radiogroup", { name: "Picture options" });
}
async function openMenu(name: string) {
  fireEvent.pointerDown(screen.getByRole("button", { name }), { button: 0 });
  return screen.findByRole("menu");
}

describe("AvatarSection", () => {
  beforeEach(async () => {
    await i18n.changeLanguage("en");
  });
  afterEach(() => {
    cleanup();
    resetFiller();
    dismissAllToasts();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  describe("candidate cells", () => {
    it("first cell is \"No avatar\", then candidates in list order; the current one has aria-checked, the others don't", async () => {
      setup({ list: THREE });
      await ready();
      const cells = radios();
      expect(cells.map(c => c.getAttribute("aria-label"))).toEqual([
        "No picture",
        `Picture uploaded ${dateLabel("2026-03-05T12:00:00.000Z")}`,
        `Picture uploaded ${dateLabel("2026-02-05T12:00:00.000Z")}`,
        `Picture uploaded ${dateLabel("2026-01-05T12:00:00.000Z")}`,
      ]);
      expect(cells.map(c => c.getAttribute("aria-checked"))).toEqual(["false", "true", "false", "false"]);
    });

    it("no current candidate -> the \"No avatar\" cell is selected", async () => {
      setup({ list: { ...THREE, candidates: THREE.candidates.map(c => ({ ...c, current: false })) } });
      await ready();
      expect(radios().map(c => c.getAttribute("aria-checked"))).toEqual(["true", "false", "false", "false"]);
    });

    it("an OIDC-sourced candidate uses the sign-in service name as its cell name", async () => {
      setup({ list: { candidates: [candidate(ID_A, { source: "oidc", providerName: "Corp SSO" })], auto: true, refreshable: [] } });
      await ready();
      expect(radios()[1]).toHaveAccessibleName("Picture from Corp SSO");
    });

    it("an unlinked OIDC candidate (providerName is null) isn't called \"Upload\"", async () => {
      setup({ list: { candidates: [candidate(ID_A, { source: "oidc", providerName: null })], auto: true, refreshable: [] } });
      await ready();
      expect(radios()[1]).toHaveAccessibleName("Picture from a disconnected sign-in service");
    });

    it("several uploads on the same day: radio and menu button names are distinct (including the time)", async () => {
      setup({
        list: {
          candidates: [
            candidate(ID_A, { createdAt: "2026-03-05T12:00:00.000Z" }),
            candidate(ID_B, { createdAt: "2026-03-05T12:07:00.000Z" }),
          ],
          auto: false,
          refreshable: [],
        },
      });
      await ready();
      const names = radios().map(c => c.getAttribute("aria-label"));
      expect(new Set(names).size).toBe(3);
      const menus = screen.getAllByRole("button", { name: /^More actions for / }).map(b => b.getAttribute("aria-label"));
      expect(new Set(menus).size).toBe(2);
    });

    it("empty list: only the \"No avatar\" cell, shows the empty state and the usage note", async () => {
      setup();
      await ready();
      expect(radios()).toHaveLength(1);
      expect(screen.getByText("You haven't uploaded a picture yet.")).toBeInTheDocument();
      expect(screen.getByText("Profile pictures count toward your storage, original and cropped.")).toBeInTheDocument();
    });

    it("zh-TW cell names and usage note", async () => {
      await i18n.changeLanguage("zh-TW");
      setup({ list: THREE });
      await screen.findByRole("radiogroup", { name: "頭貼候選" });
      expect(screen.getByRole("radio", { name: "不使用頭貼" })).toBeInTheDocument();
      expect(screen.getByText("頭貼的原圖與裁切後的圖都會計入你的儲存空間。")).toBeInTheDocument();
    });

    it("shows loading text while loading; shows error and retry on failure, retry refetches the list", async () => {
      const { calls } = setup({ listStatus: 500 });
      expect(screen.getByText("Loading pictures…")).toBeInTheDocument();
      expect(await screen.findByText("Couldn't load your pictures.")).toBeInTheDocument();
      expect(screen.queryByRole("radiogroup")).not.toBeInTheDocument();
      const before = listCalls(calls).length;
      fireEvent.click(screen.getByRole("button", { name: "Try again" }));
      await waitFor(() => expect(listCalls(calls).length).toBe(before + 1));
    });
  });

  describe("roving tabindex and keyboard", () => {
    it("only the current cell has tabIndex=0", async () => {
      setup({ list: THREE });
      await ready();
      expect(radios().map(c => c.tabIndex)).toEqual([-1, 0, -1, -1]);
    });

    it("left / right arrows move focus and the single tab stop (without selecting or sending a request); no wrap at the ends", async () => {
      const { calls } = setup({ list: THREE });
      await ready();
      const cells = radios();
      cells[1]!.focus();
      fireEvent.keyDown(cells[1]!, { key: "ArrowRight" });
      expect(cells[2]).toHaveFocus();
      expect(radios().map(c => c.tabIndex)).toEqual([-1, -1, 0, -1]);
      fireEvent.keyDown(cells[2]!, { key: "ArrowLeft" });
      fireEvent.keyDown(cells[1]!, { key: "ArrowLeft" });
      expect(cells[0]).toHaveFocus();
      fireEvent.keyDown(cells[0]!, { key: "ArrowLeft" });
      expect(cells[0]).toHaveFocus();
      expect(cells.map(c => c.getAttribute("aria-checked"))).toEqual(["false", "true", "false", "false"]);
      expect(mutations(calls)).toHaveLength(0);
    });

    it("up / down arrows move focus like left / right, no wrap at the ends", async () => {
      setup({ list: THREE });
      await ready();
      const cells = radios();
      cells[1]!.focus();
      fireEvent.keyDown(cells[1]!, { key: "ArrowDown" });
      expect(cells[2]).toHaveFocus();
      fireEvent.keyDown(cells[2]!, { key: "ArrowUp" });
      fireEvent.keyDown(cells[1]!, { key: "ArrowUp" });
      expect(cells[0]).toHaveFocus();
      fireEvent.keyDown(cells[0]!, { key: "ArrowUp" });
      expect(cells[0]).toHaveFocus();
    });

    it("after focus leaves the group the Tab stop returns to the selected cell; moving inside the group doesn't reset it", async () => {
      setup({ list: THREE });
      await ready();
      const cells = radios();
      cells[1]!.focus();
      fireEvent.keyDown(cells[1]!, { key: "ArrowRight" });
      expect(radios().map(c => c.tabIndex)).toEqual([-1, -1, 0, -1]);
      act(() => screen.getByRole("button", { name: "Upload a picture" }).focus());
      expect(radios().map(c => c.tabIndex)).toEqual([-1, 0, -1, -1]);
    });

    it("Home / End jump to the first and last cell", async () => {
      setup({ list: THREE });
      await ready();
      const cells = radios();
      cells[1]!.focus();
      fireEvent.keyDown(cells[1]!, { key: "End" });
      expect(cells[3]).toHaveFocus();
      expect(radios().map(c => c.tabIndex)).toEqual([-1, -1, -1, 0]);
      fireEvent.keyDown(cells[3]!, { key: "Home" });
      expect(cells[0]).toHaveFocus();
      expect(radios().map(c => c.tabIndex)).toEqual([0, -1, -1, -1]);
    });
  });

  describe("selecting", () => {
    it("clicking a candidate sends PUT /api/auth/avatar { candidateId }, success shows a toast", async () => {
      const { calls } = setup({ list: THREE });
      await ready();
      fireEvent.click(radios()[2]!);
      await waitFor(() => expect(mutations(calls)).toHaveLength(1));
      expect(mutations(calls)[0]).toMatchObject({ method: "PUT", url: "/api/auth/avatar" });
      expect(JSON.parse(String(mutations(calls)[0]!.body))).toEqual({ candidateId: ID_B });
      expect(await screen.findByText("Profile picture updated")).toBeInTheDocument();
    });

    it("choosing \"No avatar\" sends { candidateId: null }", async () => {
      const { calls } = setup({ list: THREE });
      await ready();
      fireEvent.click(radios()[0]!);
      await waitFor(() => expect(mutations(calls)).toHaveLength(1));
      expect(JSON.parse(String(mutations(calls)[0]!.body))).toEqual({ candidateId: null });
    });

    it("clicking the already selected cell sends no request", async () => {
      const { calls } = setup({ list: THREE });
      await ready();
      fireEvent.click(radios()[1]!);
      await settle();
      expect(mutations(calls)).toHaveLength(0);
    });

    it("failure: server_busy shows the busy message; other errors show the generic error; no success toast in either case", async () => {
      const { calls } = setup({
        list: THREE,
        respond: c => (c.method === "PUT" ? json(409, { error: { code: "server_busy", message: "busy" } }) : undefined),
      });
      await ready();
      fireEvent.click(radios()[2]!);
      expect(await screen.findByText("The server is busy. Please try again shortly.")).toBeInTheDocument();
      expect(screen.queryByText("Profile picture updated")).not.toBeInTheDocument();
      expect(mutations(calls)).toHaveLength(1);
    });

    it("failure: a non-busy error shows the generic error message", async () => {
      setup({ list: THREE, respond: c => (c.method === "PUT" ? json(500, { error: { code: "internal", message: "x" } }) : undefined) });
      await ready();
      fireEvent.click(radios()[2]!);
      expect(await screen.findByText("Something went wrong. Please try again.")).toBeInTheDocument();
    });

    it("404 (candidate just deleted in another tab) -> refetches the list, no error toast", async () => {
      const { calls } = setup({
        list: THREE,
        respond: c => (c.method === "PUT" ? json(404, { error: { code: "not_found", message: "gone" } }) : undefined),
      });
      await ready();
      const before = listCalls(calls).length;
      fireEvent.click(radios()[2]!);
      await waitFor(() => expect(listCalls(calls).length).toBe(before + 1));
      expect(screen.queryByText("Something went wrong. Please try again.")).not.toBeInTheDocument();
    });
  });

  describe("menu button and structure", () => {
    it("the menu button isn't inside any radio; Tab order is one stop for the radiogroup, then each candidate's menu button", async () => {
      setup({ list: THREE });
      await ready();
      const group = screen.getByRole("radiogroup", { name: "Picture options" });
      const menus = screen.getAllByRole("button", { name: /^More actions for / });
      expect(menus).toHaveLength(3);
      for (const menu of menus) expect(group.contains(menu)).toBe(false);
      for (const radio of radios()) expect(radio.querySelector("button")).toBeNull();
      const focusables = [...document.querySelectorAll<HTMLElement>("button, [tabindex]")].filter(el => el.tabIndex >= 0 && el.closest("[data-radix-popper-content-wrapper]") === null);
      const order = focusables.filter(el => el.getAttribute("role") === "radio" || el.getAttribute("aria-label")?.startsWith("More actions for "));
      expect(order.map(el => el.getAttribute("role") ?? "menu")).toEqual(["radio", "menu", "menu", "menu"]);
    });

    it("the radiogroup and the menu button group share one grid template, and neither is display: contents", async () => {
      setup({ list: THREE });
      await ready();
      const group = screen.getByRole("radiogroup", { name: "Picture options" });
      const menuGrid = screen.getAllByRole("button", { name: /^More actions for / })[0]!.parentElement!;
      const template = (el: HTMLElement) => el.className.split(/\s+/).filter(c => c.startsWith("grid-cols-"));
      expect(template(group)).toHaveLength(1);
      expect(template(group)).toEqual(template(menuGrid));
      for (const el of [group, menuGrid]) {
        expect(el.className).toContain("col-start-1");
        expect(el.className).toContain("row-start-1");
        expect(el.className).not.toContain("contents");
      }
    });

    it("the menu button's reveal class and the ancestor's group/avatarcell are both present (the whole area's menu buttons only appear on hover)", async () => {
      setup({ list: THREE });
      await ready();
      const group = screen.getByRole("radiogroup", { name: "Picture options" });
      expect(group.parentElement!.className.split(/\s+/)).toContain("group/avatarcell");
      const menu = screen.getAllByRole("button", { name: /^More actions for / })[0]!;
      expect(menu.className).toContain("group-hover/avatarcell:opacity-100");
      expect(menu.className).toContain("group-has-[:focus-visible]/avatarcell:opacity-100");
    });

    it("menu button is 24px visually; on touch devices the tap target grows to 40x44", async () => {
      setup({ list: THREE });
      await ready();
      const classes = screen.getAllByRole("button", { name: /^More actions for / })[0]!.className.split(/\s+/);
      expect(classes).toEqual(expect.arrayContaining(["h-6", "w-6", "relative"]));
      expect(classes).toEqual(
        expect.arrayContaining(["pointer-coarse:before:absolute", "pointer-coarse:before:-inset-x-2", "pointer-coarse:before:-inset-y-2.5"]),
      );
    });

    it("the menu has two items, \"Adjust crop\" and \"Delete\"", async () => {
      setup({ list: THREE });
      await ready();
      const menu = await openMenu(`More actions for Picture uploaded ${dateLabel("2026-02-05T12:00:00.000Z")}`);
      expect(within(menu).getByRole("menuitem", { name: "Adjust crop" })).toBeInTheDocument();
      expect(within(menu).getByRole("menuitem", { name: "Delete" })).toBeInTheDocument();
    });
  });

  describe("adjust crop", () => {
    it("menu -> \"Adjust crop\" opens the crop dialog with that candidate as the source; unmounted after the dialog closes", async () => {
      setup({ list: THREE });
      await ready();
      const menu = await openMenu(`More actions for Picture uploaded ${dateLabel("2026-02-05T12:00:00.000Z")}`);
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Adjust crop" }));
      const dialog = await screen.findByRole("dialog", { name: "Adjust picture" });
      expect(dialog).toHaveAttribute("data-kind", "existing");
      expect(dialog).toHaveAttribute("data-name", ID_B);
      fireEvent.click(within(dialog).getByRole("button", { name: "close-stub" }));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Adjust picture" })).not.toBeInTheDocument());
    });
  });

  describe("upload and pre-check", () => {
    const pick = (file: File) => {
      const input = screen.getByTestId("avatar-file-input") as HTMLInputElement;
      fireEvent.change(input, { target: { files: [file] } });
    };
    /** Only `size` is large: the component reads nothing else before the dialog, which is a stand-in here. */
    const fileOf = (bytes: number, name = "alice.png") => Object.defineProperty(new File([new Uint8Array(8)], name, { type: "image/png" }), "size", { value: bytes });

    it("after choosing a file the input's value is cleared (choosing the same file again after cancelling must fire change)", async () => {
      setup();
      await ready();
      const input = screen.getByTestId("avatar-file-input") as HTMLInputElement;
      const writes: string[] = [];
      Object.defineProperty(input, "value", {
        configurable: true,
        get: () => "",
        set: (v: string) => {
          writes.push(v);
        },
      });
      fireEvent.change(input, { target: { files: [fileOf(10)] } });
      expect(writes).toEqual([""]);
    });

    it("the button accepts only PNG / JPEG / WebP", async () => {
      setup();
      await ready();
      expect(screen.getByTestId("avatar-file-input")).toHaveAttribute("accept", "image/png,image/jpeg,image/webp");
    });

    it.each([
      ["lower than 10 MiB", 1000],
      ["higher than 10 MiB", 52_428_800],
      ["missing", undefined],
    ])("site upload limit %s, choosing 10 MiB + 1 byte -> shows the 10 MB limit in the block, no dialog opened, no request sent", async (_name, maxUploadBytes) => {
      const { calls } = setup({ maxUploadBytes });
      await ready();
      await settle();
      pick(fileOf(10_485_761));
      expect(await screen.findByRole("alert")).toHaveTextContent("The image is larger than the 10 MB limit.");
      expect(screen.queryByRole("dialog")).not.toBeInTheDocument();
      expect(mutations(calls)).toHaveLength(0);
    });

    it("exactly 10 MiB, even with a lower site upload limit -> opens the crop dialog and clears the earlier over-limit message", async () => {
      setup({ maxUploadBytes: 1000 });
      await ready();
      await settle();
      pick(fileOf(10_485_761));
      await screen.findByRole("alert");
      pick(fileOf(10_485_760, "bob.png"));
      const dialog = await screen.findByRole("dialog", { name: "Adjust picture" });
      expect(dialog).toHaveAttribute("data-kind", "new");
      expect(dialog).toHaveAttribute("data-name", "bob.png");
      expect(screen.queryByRole("alert")).not.toBeInTheDocument();
    });
  });

  describe("delete", () => {
    async function openDelete(iso: string) {
      const menu = await openMenu(`More actions for Picture uploaded ${dateLabel(iso)}`);
      fireEvent.click(within(menu).getByRole("menuitem", { name: "Delete" }));
      return screen.findByRole("dialog", { name: "Delete this picture?" });
    }

    it("\"Delete\" opens a confirm dialog (mentions the freed space), no request before confirming", async () => {
      const { calls } = setup({ list: THREE });
      await ready();
      const dialog = await openDelete("2026-02-05T12:00:00.000Z");
      expect(dialog).toHaveTextContent(`This can't be undone. It frees ${formatBytes(4000)}.`);
      await settle();
      expect(mutations(calls)).toHaveLength(0);
    });

    it("the confirm dialog says which picture is being deleted", async () => {
      setup({ list: THREE });
      await ready();
      const dialog = await openDelete("2026-02-05T12:00:00.000Z");
      expect(within(dialog).getByText(`Picture uploaded ${dateLabel("2026-02-05T12:00:00.000Z")}`)).toBeInTheDocument();
    });

    describe("focus after delete", () => {
      function stateful() {
        let candidates = THREE.candidates;
        return setup({
          list: THREE,
          respond: c => {
            if (c.method === "DELETE") {
              const id = c.url.split("/").pop();
              candidates = candidates.filter(x => x.id !== id);
              return json(204);
            }
            if (c.method === "GET" && c.url === "/api/auth/avatars") return json(200, { ...THREE, candidates });
            return undefined;
          },
        });
      }
      async function remove(iso: string) {
        const dialog = await openDelete(iso);
        fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
        await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete this picture?" })).not.toBeInTheDocument());
      }

      it("deleting a middle one -> focus goes to the next cell at that position", async () => {
        stateful();
        await ready();
        await remove("2026-02-05T12:00:00.000Z");
        await waitFor(() => expect(radios()).toHaveLength(3));
        await waitFor(() => expect(radios()[2]).toHaveFocus());
        expect(radios().map(c => c.tabIndex)).toEqual([-1, -1, 0]);
      });

      it("deleting the last one -> focus goes to the previous cell", async () => {
        stateful();
        await ready();
        await remove("2026-01-05T12:00:00.000Z");
        await waitFor(() => expect(radios()).toHaveLength(3));
        await waitFor(() => expect(radios()[2]).toHaveFocus());
      });

      it("deleting every candidate -> focus goes to the upload button", async () => {
        let candidates = [candidate(ID_A, { current: true })];
        setup({
          respond: c => {
            if (c.method === "DELETE") {
              candidates = [];
              return json(204);
            }
            if (c.method === "GET" && c.url === "/api/auth/avatars") return json(200, { candidates, auto: false, refreshable: [] });
            return undefined;
          },
        });
        await ready();
        await remove("2026-03-05T12:00:00.000Z");
        await waitFor(() => expect(radios()).toHaveLength(1));
        await waitFor(() => expect(screen.getByRole("button", { name: "Upload a picture" })).toHaveFocus());
      });
    });

    it("cancel sends no request and the dialog closes", async () => {
      const { calls } = setup({ list: THREE });
      await ready();
      const dialog = await openDelete("2026-02-05T12:00:00.000Z");
      fireEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
      await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
      expect(mutations(calls)).toHaveLength(0);
    });

    it("after confirming DELETE is sent; deleting the current one -> shows the \"switch to initial letter\" toast", async () => {
      const { calls } = setup({ list: THREE });
      await ready();
      const dialog = await openDelete("2026-03-05T12:00:00.000Z");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(mutations(calls)).toHaveLength(1));
      expect(mutations(calls)[0]).toMatchObject({ method: "DELETE", url: `/api/auth/avatars/${ID_A}` });
      expect(await screen.findByText("Deleted. Your initial is shown instead.")).toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete this picture?" })).not.toBeInTheDocument());
    });

    it("deleting a non-current one -> the ordinary \"deleted\" toast", async () => {
      setup({ list: THREE });
      await ready();
      const dialog = await openDelete("2026-02-05T12:00:00.000Z");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      expect(await screen.findByText("Picture deleted.")).toBeInTheDocument();
      expect(screen.queryByText("Deleted. Your initial is shown instead.")).not.toBeInTheDocument();
    });

    it("404 -> refetches the list, dialog closes", async () => {
      const { calls } = setup({
        list: THREE,
        respond: c => (c.method === "DELETE" ? json(404, { error: { code: "not_found", message: "gone" } }) : undefined),
      });
      await ready();
      const before = listCalls(calls).length;
      const dialog = await openDelete("2026-02-05T12:00:00.000Z");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      await waitFor(() => expect(listCalls(calls).length).toBe(before + 1));
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete this picture?" })).not.toBeInTheDocument());
    });

    it("server_busy -> busy message, dialog closes; no success toast", async () => {
      setup({
        list: THREE,
        respond: c => (c.method === "DELETE" ? json(409, { error: { code: "server_busy", message: "busy" } }) : undefined),
      });
      await ready();
      const dialog = await openDelete("2026-02-05T12:00:00.000Z");
      fireEvent.click(within(dialog).getByRole("button", { name: "Delete" }));
      expect(await screen.findByText("The server is busy. Please try again shortly.")).toBeInTheDocument();
      expect(screen.queryByText("Picture deleted.")).not.toBeInTheDocument();
      await waitFor(() => expect(screen.queryByRole("dialog", { name: "Delete this picture?" })).not.toBeInTheDocument());
    });
  });

  it("current avatar preview: shows the image when user.avatar is set (64 px)", async () => {
    vi.stubGlobal("fetch", vi.fn());
    const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    queryClient.setQueryData(["me"], { ...USER, avatar: { id: ID_A, v: 7, pending: false } });
    queryClient.setQueryData(["avatars"], { candidates: [], auto: false, refreshable: [] });
    queryClient.setQueryData(["auth-config"], { providers: [] });
    render(
      <QueryClientProvider client={queryClient}>
        <AvatarSection />
      </QueryClientProvider>,
    );
    const img = document.querySelector("section img") as HTMLImageElement;
    expect(img.getAttribute("src")).toBe(`/api/avatars/${ID_A}?v=7`);
    expect((img.parentElement as HTMLElement).style.width).toBe("64px");
  });
});

describe("AvatarSection: sign-in service avatars", () => {
  const SSO = "Corp SSO";
  const IDENTITY_ID = "3c4d5e6f-d9cb-469f-a165-708677289511";
  const IDENTITY_B = "4d5e6f70-d9cb-469f-a165-708677289512";
  const identityWith = (displayName: string, icon: IdentityDto["providers"][number]["icon"]): IdentityDto => ({
    id: IDENTITY_ID,
    issuer: "https://idp.example.com",
    providers: [{ id: "p1", displayName, icon } as IdentityDto["providers"][number]],
    createdAt: "2026-10-01T00:00:00.000Z",
    lastLoginAt: null,
    unlinkable: true,
  });
  const oidcList = (over: Partial<AvatarCandidateDto> = {}, refreshable: AvatarListDto["refreshable"] = []): AvatarListDto => ({
    candidates: [candidate(ID_A, { source: "oidc", providerName: SSO, current: true, ...over })],
    auto: true,
    refreshable,
  });
  const refreshButtons = () => screen.queryAllByRole("button", { name: /^Use my .* picture$/ });
  const png = () => new Response(new Uint8Array([9, 9]), { status: 200, headers: { "content-type": "image/png" } });
  const isFillCall = (c: Call) => c.url.endsWith("/original") || (c.method === "PUT" && c.url.endsWith("/display"));
  const NO_SPACE = "Not enough storage. Others can't see this picture yet.";

  beforeEach(async () => {
    resetFiller();
    await i18n.changeLanguage("en");
  });
  afterEach(() => {
    cleanup();
    resetFiller();
    dismissAllToasts();
    vi.unstubAllGlobals();
    vi.clearAllMocks();
  });

  describe("source icon", () => {
    it("an OIDC candidate overlays the matching sign-in service's icon; uploaded candidates and unlinked OIDC candidates don't", async () => {
      setup({
        identities: [identityWith(SSO, { type: "builtin", name: "generic" })],
        list: {
          candidates: [
            candidate(ID_A, { source: "oidc", providerName: SSO, current: true }),
            candidate(ID_B, { source: "oidc", providerName: null }),
            candidate(ID_C, { source: "upload" }),
          ],
          auto: true,
          refreshable: [],
        },
      });
      await ready();
      await waitFor(() => expect(screen.getAllByTestId("avatar-source-icon")).toHaveLength(1));
      const [, oidc, unlinked, upload] = radios();
      expect(oidc!.querySelector('[data-provider-icon="generic"]')).not.toBeNull();
      expect(within(unlinked!).queryByTestId("avatar-source-icon")).toBeNull();
      expect(within(upload!).queryByTestId("avatar-source-icon")).toBeNull();
    });

    it("when the admin picks \"none\" for the icon (icon is null) no empty circle is overlaid", async () => {
      setup({ identities: [identityWith(SSO, null)], list: oidcList() });
      await ready();
      await settle();
      expect(screen.queryByTestId("avatar-source-icon")).toBeNull();
    });
  });

  describe("use X's avatar", () => {
    it("refreshable: one button per identity, name contains the service name", async () => {
      setup({ list: oidcList({}, [{ identityId: IDENTITY_ID, providerName: SSO }, { identityId: IDENTITY_B, providerName: "Other IdP" }]) });
      await ready();
      expect(refreshButtons().map(b => b.textContent)).toEqual(["Use my Corp SSO picture", "Use my Other IdP picture"]);
    });

    it("empty refreshable -> no button", async () => {
      setup({ list: oidcList() });
      await ready();
      expect(refreshButtons()).toHaveLength(0);
    });

    it("pressing sends POST (that identity's URL): success toast, list replaced with the response, button disappears, focus goes to the selected cell", async () => {
      const after: AvatarListDto = oidcList({ id: ID_B, avatar: { id: ID_B, v: 2 } }, []);
      let refreshed = false;
      const { calls } = setup({
        list: oidcList({}, [{ identityId: IDENTITY_ID, providerName: SSO }]),
        respond: c => {
          if (c.method === "POST") {
            refreshed = true;
            return json(200, after);
          }
          return refreshed && c.url === "/api/auth/avatars" ? json(200, after) : undefined;
        },
      });
      await ready();
      const button = refreshButtons()[0]!;
      button.focus();
      fireEvent.click(button);
      await waitFor(() => expect(mutations(calls).map(c => `${c.method} ${c.url}`)).toEqual([`POST /api/auth/avatars/oidc/${IDENTITY_ID}/refresh`]));
      expect(await screen.findByText("Profile picture updated")).toBeInTheDocument();
      await waitFor(() => expect(refreshButtons()).toHaveLength(0));
      await waitFor(() => expect(radios()[1]).toHaveFocus());
    });

    it("while the request is in flight the button is aria-disabled (still holds focus), pressing again doesn't send a second request", async () => {
      let release: (() => void) | undefined;
      const gate = new Promise<void>(resolve => {
        release = resolve;
      });
      const same = oidcList({}, [{ identityId: IDENTITY_ID, providerName: SSO }]);
      const { calls } = setup({
        list: same,
        respond: c => (c.method === "POST" ? (gate.then(() => json(200, same)) as unknown as Response) : undefined),
      });
      await ready();
      const button = refreshButtons()[0]!;
      button.focus();
      fireEvent.click(button);
      await waitFor(() => expect(button).toHaveAttribute("aria-disabled", "true"));
      expect(button).not.toBeDisabled();
      expect(button).toHaveFocus();
      fireEvent.click(button);
      await settle();
      expect(mutations(calls)).toHaveLength(1);
      release?.();
      await waitFor(() => expect(button).not.toHaveAttribute("aria-disabled"));
      expect(button).toHaveFocus();
    });

    it.each([
      [422, "avatar_fetch_failed", "Couldn't get your picture from Corp SSO."],
      [409, "server_busy", "The server is busy. Please try again shortly."],
      [409, "storage_quota_exceeded", "Storage is full"],
      [429, "too_many_requests", "Too many requests. Please slow down."],
      [500, "internal", "Something went wrong. Please try again."],
    ])("%i %s -> the matching text, and no success toast", async (status, code, text) => {
      setup({
        list: oidcList({}, [{ identityId: IDENTITY_ID, providerName: SSO }]),
        respond: c => (c.method === "POST" ? json(status, { error: { code, message: "x" } }) : undefined),
      });
      await ready();
      fireEvent.click(refreshButtons()[0]!);
      expect(await screen.findByText(text)).toBeInTheDocument();
      expect(screen.queryByText("Profile picture updated")).not.toBeInTheDocument();
      await waitFor(() => expect(refreshButtons()[0]).not.toHaveAttribute("aria-disabled"));
    });

    it("404 (identity just unlinked) -> refetches the list, no error popup", async () => {
      let gone = false;
      const { calls } = setup({
        list: oidcList({}, [{ identityId: IDENTITY_ID, providerName: SSO }]),
        respond: c => {
          if (c.method === "POST") {
            gone = true;
            return json(404, { error: { code: "not_found", message: "x" } });
          }
          return gone && c.url === "/api/auth/avatars" ? json(200, oidcList()) : undefined;
        },
      });
      await ready();
      const before = listCalls(calls).length;
      const button = refreshButtons()[0]!;
      button.focus();
      fireEvent.click(button);
      await waitFor(() => expect(listCalls(calls).length).toBe(before + 1));
      await waitFor(() => expect(refreshButtons()).toHaveLength(0));
      await waitFor(() => expect(radios()[1]).toHaveFocus());
      expect(screen.queryByText("Something went wrong. Please try again.")).not.toBeInTheDocument();
    });

    it("zh-TW text", async () => {
      await i18n.changeLanguage("zh-TW");
      setup({
        list: oidcList({}, [{ identityId: IDENTITY_ID, providerName: SSO }]),
        respond: c => (c.method === "POST" ? json(422, { error: { code: "avatar_fetch_failed", message: "x" } }) : undefined),
      });
      const button = await screen.findByRole("button", { name: "改用 Corp SSO 的頭貼" });
      fireEvent.click(button);
      expect(await screen.findByText("無法從 Corp SSO 取得頭貼。")).toBeInTheDocument();
    });
  });

  describe("background regeneration", () => {
    it("a pending candidate in the list -> reads the original and sends back the display image (with version); after the list is refetched at the same version it isn't sent again", async () => {
      const { calls, queryClient } = setup({
        list: oidcList({ pending: true, avatar: { id: ID_A, v: 5 } }),
        respond: c => {
          if (c.url === `/api/auth/avatars/${ID_A}/original`) return png();
          if (c.method === "PUT" && c.url === `/api/auth/avatars/${ID_A}/display`) return json(200, {});
          return undefined;
        },
      });
      await ready();
      await waitFor(() => expect(calls.filter(isFillCall).map(c => c.method)).toEqual(["GET", "PUT"]));
      const put = calls.find(c => c.method === "PUT" && c.url.endsWith("/display"))!;
      expect((put.body as FormData).get("version")).toBe("5");
      // A successful write invalidates the list; if it comes back at the same pending version, it must not be regenerated again.
      await waitFor(() => expect(listCalls(calls).length).toBeGreaterThan(1));
      await act(async () => {
        await queryClient.invalidateQueries({ queryKey: ["avatars"] });
      });
      await settle();
      expect(calls.filter(isFillCall)).toHaveLength(2);
    });

    it("candidates with pending false (including uploads) aren't regenerated", async () => {
      const { calls } = setup({
        list: { candidates: [candidate(ID_A, { source: "oidc", providerName: SSO, current: true }), candidate(ID_B)], auto: true, refreshable: [] },
      });
      await ready();
      await settle();
      expect(calls.filter(isFillCall)).toHaveLength(0);
    });

    it("regeneration fails for lack of space -> shows a note attached to that cell; after any later successful avatar write it retries and the note disappears", async () => {
      let puts = 0;
      setup({
        list: {
          candidates: [candidate(ID_A, { source: "oidc", providerName: SSO, current: true, pending: true }), candidate(ID_B)],
          auto: true,
          refreshable: [],
        },
        respond: c => {
          if (c.url === `/api/auth/avatars/${ID_A}/original`) return png();
          if (c.method === "PUT" && c.url === `/api/auth/avatars/${ID_A}/display`) {
            puts += 1;
            return puts === 1 ? json(409, { error: { code: "storage_quota_exceeded", message: "full" } }) : json(200, {});
          }
          return undefined;
        },
      });
      await ready();
      const note = await screen.findByText(NO_SPACE);
      expect(radios()[1]).toHaveAttribute("aria-describedby", note.id);
      expect(radios()[2]).not.toHaveAttribute("aria-describedby");
      fireEvent.click(radios()[2]!);
      await waitFor(() => expect(puts).toBe(2));
      await waitFor(() => expect(screen.queryByText(NO_SPACE)).not.toBeInTheDocument());
    });

    it("choosing \"Adjust crop\" registers at that moment: even if regeneration is already running it isn't sent, only after the crop dialog closes", async () => {
      let open: () => void = () => undefined;
      const gate = new Promise<void>(resolve => {
        open = resolve;
      });
      const { calls } = setup({
        list: oidcList({ pending: true }),
        respond: c => {
          if (c.url === `/api/auth/avatars/${ID_A}/original`) return gate.then(() => png()) as unknown as Response;
          if (c.method === "PUT" && c.url === `/api/auth/avatars/${ID_A}/display`) return json(200, {});
          return undefined;
        },
      });
      await ready();
      await waitFor(() => expect(calls.some(c => c.url.endsWith("/original"))).toBe(true));
      await openMenu(`More actions for Picture from ${SSO}`);
      fireEvent.click(screen.getByRole("menuitem", { name: "Adjust crop" }));
      await screen.findByRole("dialog", { name: "Adjust picture" });
      open();
      await settle();
      await settle();
      expect(calls.some(c => c.method === "PUT" && c.url.endsWith("/display"))).toBe(false);
      fireEvent.click(screen.getByRole("button", { name: "close-stub" }));
      await waitFor(() => expect(calls.some(c => c.method === "PUT" && c.url.endsWith("/display"))).toBe(true));
    });

    it("other errors (500) don't show the no-space note", async () => {
      const { calls } = setup({
        list: oidcList({ pending: true }),
        respond: c => {
          if (c.url === `/api/auth/avatars/${ID_A}/original`) return png();
          if (c.method === "PUT") return json(500, { error: { code: "internal", message: "x" } });
          return undefined;
        },
      });
      await ready();
      await waitFor(() => expect(calls.some(c => c.method === "PUT")).toBe(true));
      await settle();
      expect(screen.queryByText(NO_SPACE)).not.toBeInTheDocument();
    });
  });
});
