import type { ReactNode } from "react";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { MemoryRouter, useLocation } from "react-router";
import { vi } from "vitest";
import type { ChatConversationDto, ChatNoteDto, FolderDto, GroupDto, GroupRoleDto, NoteDto } from "@knotebook/shared";
import { Toaster } from "@/components/ui/toast";
import { ChatHolderContext, createChatHolder } from "@/lib/chat-holder";
import { folderDto, groupFolder } from "@/test/folder-fixtures";
import { adminRole, customRole, groupDto, memberRole } from "@/test/fixtures";
import { pressTrigger } from "@/test/menu-trigger";

export const CID = "11111111-1111-4111-8111-111111111111";
export const MID = "44444444-4444-4444-8444-444444444444";
export const DRAFT = "77777777-7777-4777-8777-777777777777";
export const MADE = "88888888-8888-4888-8888-888888888888";
export const HOME_GROUP = "99999999-9999-4999-8999-999999999991";
export const READ_GROUP = "99999999-9999-4999-8999-999999999992";
export const FOLDER = "f1111111-1111-4111-8111-111111111111";
export const SOURCE_A = "a1111111-1111-4111-8111-111111111111";
export const SOURCE_B = "b1111111-1111-4111-8111-111111111111";

export function draft(o: Partial<ChatNoteDto> = {}): ChatNoteDto {
  return {
    id: DRAFT,
    state: "draft",
    title: "Last week",
    markdown: "## Decided\n\n- The new home page ships.",
    group: null,
    leftOut: 0,
    sources: [
      { noteId: SOURCE_A, title: "Monday meeting", groupId: null },
      { noteId: SOURCE_B, title: "Home page talk", groupId: HOME_GROUP },
    ],
    unavailableSources: 0,
    ...o,
  };
}

export function created(o: Partial<ChatNoteDto> = {}, note: Partial<NonNullable<ChatNoteDto["note"]>> = {}): ChatNoteDto {
  const { markdown: _text, ...rest } = draft();
  return { ...rest, state: "created", note: { id: MADE, path: "/n/alice/last-week", trashed: false, canDelete: true, ...note }, ...o };
}

export function conversation(note: ChatNoteDto | undefined): ChatConversationDto {
  const message = { status: "complete" as const, createdAt: "2026-01-01T00:00:00.000Z", sources: [], unavailableSources: 0 };
  return {
    id: CID,
    title: "Q",
    referencesOnly: false,
    messages: [
      { ...message, id: "33333333-3333-4333-8333-333333333333", role: "user", text: "Write it up" },
      { ...message, id: MID, role: "assistant", text: "Here is a draft.", ...(note === undefined ? {} : { note }) },
    ],
  };
}

type Answer = { status?: number; body?: unknown };
export interface FakeServer {
  note: ChatNoteDto | undefined;
  groups: GroupDto[];
  roles: Record<string, GroupRoleDto[]>;
  folders: FolderDto[];
  notes: Array<Pick<NoteDto, "id" | "folderId">>;
  /** By `METHOD path`; given the parsed body. */
  on: Record<string, (body: unknown) => Answer | Promise<Answer>>;
  requests: Array<{ key: string; body: unknown }>;
}

export function fakeServer(note?: ChatNoteDto): FakeServer {
  const server: FakeServer = {
    note,
    groups: [
      groupDto({ id: HOME_GROUP, name: "Home project" }, memberRole()),
      groupDto({ id: READ_GROUP, name: "Readers only" }, customRole()),
    ],
    roles: { [HOME_GROUP]: [adminRole({ memberCount: 1 }), memberRole({ memberCount: 3 }), customRole({ memberCount: 9, permissions: { ...customRole().permissions, read: false } })] },
    folders: [
      folderDto({ id: FOLDER, name: "Meetings" }),
      folderDto({ id: "f2", name: "2026", parentId: FOLDER }),
      groupFolder({ id: "g1", name: "Launch", groupId: HOME_GROUP }),
      groupFolder({ id: "g2", name: "Locked", groupId: HOME_GROUP, create: false }),
    ],
    notes: [],
    on: {},
    requests: [],
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const path = String(input);
      const key = `${init?.method ?? "GET"} ${path}`;
      const body: unknown = typeof init?.body === "string" ? JSON.parse(init.body) : undefined;
      server.requests.push({ key, body });
      const reply = (a: Answer) => new Response(a.status === 204 ? null : JSON.stringify(a.body ?? {}), { status: a.status ?? 200, headers: { "Content-Type": "application/json" } });
      const own = server.on[key];
      if (own !== undefined) return reply(await own(body));
      if (key === `GET /api/ai/chat/conversations/${CID}`) return reply({ body: conversation(server.note) });
      if (key === "GET /api/groups") return reply({ body: server.groups });
      if (key === "GET /api/folders") return reply({ body: { folders: server.folders } });
      if (key === "GET /api/notes") return reply({ body: server.notes });
      const roles = /^GET \/api\/groups\/([^/]+)\/roles$/.exec(key);
      if (roles !== null) return reply({ body: server.roles[roles[1]!] ?? [] });
      return reply(refused(404, "not_found"));
    }),
  );
  return server;
}

export const refused = (status: number, code: string): Answer => ({ status, body: { error: { code, message: "Words for a model." } } });
export const sent = (server: FakeServer, key: string) => server.requests.filter((r) => r.key === key);

function Where() {
  const loc = useLocation();
  return <output data-testid="where">{loc.pathname}</output>;
}

export async function renderInChat(ui: ReactNode) {
  const queryClient = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(
    <MemoryRouter initialEntries={[`/chat/${CID}`]}>
      <QueryClientProvider client={queryClient}>
        <ChatHolderContext.Provider value={createChatHolder("alice")}>
          <button type="button">Elsewhere</button>
          {ui}
          <Toaster />
        </ChatHolderContext.Provider>
      </QueryClientProvider>
      <Where />
    </MemoryRouter>,
  );
  await settle();
  return { ...view, queryClient };
}

/** Lets every fake answer already on its way arrive and be drawn. Turns of the event loop and not one wait: a slow machine gets as many. */
export async function settle() {
  for (let turn = 0; turn < 12; turn++) {
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 1));
    });
  }
}

export async function press(el: HTMLElement) {
  el.focus();
  fireEvent.click(el);
  await settle();
}

export async function pickPlace(name: string, scope: HTMLElement = document.body) {
  pressTrigger(within(scope).getByRole("button", { name: /^Location/ }));
  fireEvent.click(await screen.findByRole("menuitemradio", { name }));
  await settle();
}
