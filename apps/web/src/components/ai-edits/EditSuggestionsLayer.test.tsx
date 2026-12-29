import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, screen, waitFor, within } from "@testing-library/react";
import { onlineManager } from "@tanstack/react-query";
import { AI_SSE_EVENTS, REWRITE_ACTION_ID, type ChatStatusDto, type EditActionResult, type EditSuggestionDto } from "@knotebook/shared";
import { BlockNoteEditor } from "@blocknote/core";
import i18n from "@/i18n";
import { AI_OVERLAY_TARGET_CLASS, createAiOverlayExtension } from "@/collab/ai-overlay";
import { noteSchema } from "@/collab/schema";
import { useAiSession, type AiSessionValue } from "@/components/ai/AiSession";
import { SelectionAiBox } from "@/components/ai/SelectionAiBox";
import { dismissAllToasts } from "@/components/ui/toast";
import { ChatHolderContext, createChatHolder } from "@/lib/chat-holder";
import { renderAiHost, selectInBlock, type AnyEditor } from "@/test/ai-host";
import { stubLayoutTier } from "@/test/layout-tier";
import { EditSuggestionsLazy } from "./EditSuggestionsLazy";
import { REREAD_DELAY_MS } from "./suggestion-places";

const loaded = vi.hoisted(() => ({ layer: 0 }));
vi.mock("./EditSuggestionsLayer", async (importOriginal) => {
  loaded.layer += 1;
  return importOriginal<object>();
});

/** Previews whose new text contains `text` report being on screen only when released. */
const held = vi.hoisted(() => ({ text: null as string | null, release: [] as Array<() => void> }));
vi.mock("@/components/versions/VersionsLazy", async (importOriginal) => {
  const { useCallback } = await import("react");
  const original = await importOriginal<typeof import("@/components/versions/VersionsLazy")>();
  type Props = Parameters<typeof original.SelectionAiPreview>[0];
  function SelectionAiPreview({ onReady, ...props }: Props) {
    const report = useCallback<NonNullable<Props["onReady"]>>(
      (preview) => {
        if (held.text !== null && JSON.stringify(preview?.after ?? null).includes(held.text)) held.release.push(() => onReady?.(preview));
        else onReady?.(preview);
      },
      [onReady],
    );
    return <original.SelectionAiPreview {...props} onReady={report} />;
  }
  return { ...original, SelectionAiPreview };
});

const p = (id: string, text: string) => ({ id, type: "paragraph", content: [{ type: "text", text, styles: {} }] });
const DOC = [p("b1", "first old text"), p("b2", "second old text"), p("b3", "third old text"), p("b4", "untouched")];
const rewrite = (n: number, more: Partial<EditSuggestionDto> = {}): EditSuggestionDto => ({
  id: `s${n}`, kind: "rewrite", baseIds: [`b${n}`], prevId: null, nextId: null, blocks: [p(`b${n}`, `${["", "first", "second", "third"][n]} new text`)], leftOut: 0, stale: false, ...more,
});

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "Content-Type": "application/json" } });

const CHAT_ON: Partial<ChatStatusDto> = { enabled: true, available: true, edits: true };

/** The server's list, and requests that answer when the test says so. */
function stubServer(initial: EditSuggestionDto[]) {
  const server = {
    list: initial,
    reads: 0,
    status: CHAT_ON as Partial<ChatStatusDto> | Promise<Partial<ChatStatusDto>>,
    statusReads: 0,
    failReads: false,
    actions: [] as Array<{ action: string; ids: string[]; open: boolean; answer: (results?: EditActionResult[]) => void; refuse: (code: string) => void; disconnect: () => void }>,
    streams: [] as Array<{ id: string; signal: AbortSignal; send: (event: string, data: unknown) => void; end: () => void; fail: (err: unknown) => void }>,
    aiCalls: [] as Array<{ send: (event: string, data: unknown) => void; end: () => void }>,
  };
  const stream = (signal: AbortSignal) => {
    let controller!: ReadableStreamDefaultController<Uint8Array>;
    const body = new ReadableStream<Uint8Array>({ start: (c) => void (controller = c) });
    signal.addEventListener("abort", () => controller.error(new DOMException("aborted", "AbortError")));
    const send = (event: string, data: unknown) => controller.enqueue(new TextEncoder().encode(`event: ${event}\ndata: ${JSON.stringify(data)}\n\n`));
    return { response: new Response(body, { headers: { "Content-Type": "text/event-stream" } }), send, end: () => controller.close(), fail: (err: unknown) => controller.error(err) };
  };
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === "/api/ai/chat/status") {
        server.statusReads += 1;
        return json(await server.status);
      }
      if (url === "/api/notes/note-2/edit-suggestions") return json({ suggestions: [] });
      if (url === "/api/notes/note-1/edit-suggestions") {
        server.reads += 1;
        return server.failReads ? json({ error: { code: "internal", message: "x" } }, 500) : json({ suggestions: server.list.filter((s) => !server.actions.some((a) => a.open && a.ids.includes(s.id))) });
      }
      const action = /^\/api\/ai\/edit-suggestions\/(apply|drop)$/.exec(url)?.[1];
      if (action !== undefined) {
        const { ids } = JSON.parse(String(init?.body)) as { ids: string[] };
        return new Promise<Response>((resolve, reject) => {
          const request = {
            action,
            ids,
            // The server leaves out of the list what it is writing.
            open: true,
            answer: (results: EditActionResult[] = ids.map((id) => ({ id, ok: true }))) => {
              request.open = false;
              server.list = server.list.filter((s) => !results.some((r) => r.id === s.id && r.ok));
              resolve(json({ results }));
            },
            refuse: (code: string) => {
              request.open = false;
              resolve(json({ error: { code, message: code } }, 429));
            },
            disconnect: () => {
              request.open = false;
              reject(new TypeError("Failed to fetch"));
            },
          };
          server.actions.push(request);
        });
      }
      const id = /^\/api\/ai\/edit-suggestions\/([^/]+)\/regenerate$/.exec(url)?.[1];
      if (id !== undefined) {
        const s = stream(init!.signal!);
        server.streams.push({ id, signal: init!.signal!, send: s.send, end: s.end, fail: s.fail });
        return s.response;
      }
      if (url === "/api/ai") {
        const s = stream(init!.signal!);
        server.aiCalls.push(s);
        return s.response;
      }
      if (url === "/api/ai/actions") return json({ actions: [{ id: REWRITE_ACTION_ID, name: "Rewrite", applyMode: "preview", kind: "quick" }] });
      if (url === "/api/ai/personal-actions") return json({ actions: [] });
      if (url === "/api/notes") return json([]);
      throw new Error(`unexpected fetch: ${url}`);
    }),
  );
  return server;
}

let editor: AnyEditor;
let session!: AiSessionValue;
const barSlot = document.createElement("div");

function Session() {
  session = useAiSession();
  return null;
}

function mount(list: EditSuggestionDto[], { enabled = true, doc = DOC as unknown[], scrollRoot = null as HTMLElement | null, status = CHAT_ON as ReturnType<typeof stubServer>["status"] } = {}) {
  const server = stubServer(list);
  server.status = status;
  editor = BlockNoteEditor.create({ schema: noteSchema, initialContent: doc as never, _tiptapOptions: { extensions: [createAiOverlayExtension()] } } as never) as unknown as AnyEditor;
  document.body.appendChild(barSlot);
  const tree = (on: boolean, noteId = "note-1") => (
    <>
      <Session />
      <SelectionAiBox />
      <EditSuggestionsLazy noteId={noteId} enabled={on} barSlot={barSlot} scrollRoot={scrollRoot} />
    </>
  );
  const holder = createChatHolder("alice");
  const host = renderAiHost({
    editor,
    children: tree(enabled),
    around: (node) => <ChatHolderContext.Provider value={holder}>{node}</ChatHolderContext.Provider>,
  });
  return { server, ...host, setEnabled: (on: boolean) => host.rerenderHost({ children: tree(on) }), openNote: (noteId: string) => host.rerenderHost({ children: tree(enabled, noteId) }) };
}

const places = () => screen.queryAllByRole("region", { name: /^AI suggestion/ });
const place = (n: number, total: number) => screen.getByRole("region", { name: `AI suggestion ${n} of ${total}` });
const button = (el: HTMLElement, name: string) => within(el).getByRole("button", { name });
const bar = () => within(barSlot);
async function ready(count: number) {
  await waitFor(() => {
    expect(places()).toHaveLength(count);
    for (const el of places()) expect(button(el, "Apply")).toBeEnabled();
    if (count > 1) expect(bar().getByRole("button", { name: "Apply all" })).toBeEnabled();
  });
}

beforeEach(async () => {
  await i18n.changeLanguage("en");
  Element.prototype.scrollIntoView = vi.fn();
});
afterEach(() => {
  vi.unstubAllGlobals();
  act(() => dismissAllToasts());
  barSlot.remove();
  held.text = null;
  held.release = [];
});

describe("when anything is read or loaded", () => {
  it("a note without suggestions reads the list and loads nothing more; one that can't be edited doesn't read it", async () => {
    const off = mount([rewrite(1)], { enabled: false });
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    expect(off.server.reads).toBe(0);
    off.unmount();
    const { server } = mount([]);
    await waitFor(() => expect(server.reads).toBe(1));
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    expect(loaded.layer).toBe(0);
    expect(barSlot).toBeEmptyDOMElement();
  });

  it.each<[string, Partial<ChatStatusDto>]>([
    ["is off", { ...CHAT_ON, enabled: false }],
    ["can't answer and the person has no conversation", { ...CHAT_ON, available: false, reason: "no_model", hasConversations: false }],
    ["can't change notes", { enabled: true, available: true }],
  ])("while chat %s the list isn't read; once it can, it is", async (_name, status) => {
    const { server } = mount([rewrite(1)], { status });
    await waitFor(() => expect(server.statusReads).toBe(1));
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    expect(server.reads).toBe(0);
    server.status = CHAT_ON;
    act(() => void window.dispatchEvent(new Event("visibilitychange")));
    await ready(1);
    expect(server.reads).toBe(1);
  });

  it("while chat can't answer, someone with a conversation still sees the suggestions and can apply them", async () => {
    const { server } = mount([rewrite(1)], { status: { ...CHAT_ON, available: false, reason: "no_model", hasConversations: true } });
    await ready(1);
    fireEvent.click(button(place(1, 1), "Apply"));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    server.actions[0]!.answer();
    await waitFor(() => expect(places()).toHaveLength(0));
  });

  it("chat turned off while all are being applied: the rest is still sent", async () => {
    const { server } = mount([rewrite(1), rewrite(2)]);
    await ready(2);
    fireEvent.click(bar().getByRole("button", { name: "Apply all" }));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    server.status = { ...CHAT_ON, enabled: false };
    const statusReads = server.statusReads;
    act(() => void window.dispatchEvent(new Event("visibilitychange")));
    await waitFor(() => expect(server.statusReads).toBeGreaterThan(statusReads));
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    act(() => void editor.updateBlock("b1", { content: "first new text" } as never));
    server.actions[0]!.answer([{ id: "s1", ok: true }]);
    await waitFor(() => expect(server.actions).toHaveLength(2));
    expect(server.actions[1]!.ids).toEqual(["s2"]);
    act(() => void editor.updateBlock("b2", { content: "second new text" } as never));
    server.actions[1]!.answer();
    await waitFor(() => expect(places()).toHaveLength(0));
    expect(screen.queryByText(/couldn't be applied/)).toBeNull();
  });

  it("chat turned off with suggestions on screen: one that is dropped goes away", async () => {
    const { server } = mount([rewrite(1), rewrite(2)]);
    await ready(2);
    server.status = { ...CHAT_ON, enabled: false };
    const statusReads = server.statusReads;
    act(() => void window.dispatchEvent(new Event("visibilitychange")));
    await waitFor(() => expect(server.statusReads).toBeGreaterThan(statusReads));
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    fireEvent.click(button(place(1, 2), "Cancel"));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    server.actions[0]!.answer();
    await waitFor(() => expect(places()).toHaveLength(1));
  });

  it("the list isn't read before the chat status is known", async () => {
    let answer!: (status: Partial<ChatStatusDto>) => void;
    const { server } = mount([rewrite(1)], { status: new Promise((resolve) => (answer = resolve)) });
    await waitFor(() => expect(server.statusReads).toBe(1));
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    expect(server.reads).toBe(0);
    answer(CHAT_ON);
    await ready(1);
  });

  it("losing the right to edit takes the marks away, though the list was read before", async () => {
    const { setEnabled } = mount([rewrite(1), rewrite(2)]);
    await ready(2);
    setEnabled(false);
    expect(places()).toHaveLength(0);
    expect(document.querySelector(`.${AI_OVERLAY_TARGET_CLASS}`)).toBeNull();
    expect(barSlot).toBeEmptyDOMElement();
  });
});

describe("one place", () => {
  it("a rewrite fades the old text and shows the difference below it, without a bar and without changing the note", async () => {
    mount([rewrite(1)]);
    const before = JSON.stringify(editor.document);
    await ready(1);
    const el = place(1, 1);
    expect(el).toHaveTextContent("first oldnew text");
    expect(document.querySelectorAll(`.${AI_OVERLAY_TARGET_CLASS}`)).toHaveLength(1);
    expect(el.previousElementSibling).toHaveAttribute("data-id", "b1");
    expect(barSlot).toBeEmptyDOMElement();
    expect(JSON.stringify(editor.document)).toBe(before);
  });

  it("an insertion fades nothing and shows only the new text; one at the start sits above the first block", async () => {
    mount([
      { ...rewrite(1), kind: "insert", baseIds: [], prevId: null, nextId: "b1", blocks: [p("n1", "opening line")] },
      { ...rewrite(2), kind: "insert", baseIds: [], prevId: "b2", nextId: "b3", blocks: [p("n2", "extra line")], leftOut: 1 },
    ]);
    await ready(2);
    expect(document.querySelector(`.${AI_OVERLAY_TARGET_CLASS}`)).toBeNull();
    expect(place(1, 2).nextElementSibling).toHaveAttribute("data-id", "b1");
    expect(place(2, 2).previousElementSibling).toHaveAttribute("data-id", "b2");
    expect(place(2, 2).querySelector('[data-diff="added"]')).toHaveTextContent("extra line");
    expect(place(2, 2)).toHaveTextContent("1 outside image or media file the AI added was left out.");
  });

  it("a deletion shows the old text struck out", async () => {
    mount([{ ...rewrite(2), kind: "delete", blocks: [] }]);
    await ready(1);
    expect(place(1, 1).querySelector('[data-diff="deleted"]')).toHaveTextContent("second old text");
  });

  it("knowledge on a heading: the preview marks the text alone and draws no icon of its own", async () => {
    const heading = (text: string) => ({ ...p("b1", text), type: "heading", props: { level: 2, knowledgeId: "k_00000001", knowledgeType: "decision" } });
    mount([rewrite(1, { blocks: [heading("first new text")] })], { doc: [heading("first old text"), ...DOC.slice(1)] });
    await ready(1);
    expect(place(1, 1).querySelector('[data-diff="changed"]')).toHaveTextContent("first oldnew text");
    expect(within(place(1, 1)).getAllByRole("button").map((b) => b.title)).toEqual(["Apply", "Cancel", "Regenerate"]);
  });

  it("a stale one is not drawn", async () => {
    mount([rewrite(1, { stale: true }), rewrite(2)]);
    await ready(1);
    expect(place(1, 1)).toHaveTextContent("second");
  });
});

describe("several places", () => {
  const three = () => [rewrite(1), rewrite(2), rewrite(3)];

  it("the bar moves between them, round at both ends, and marks where it is", async () => {
    mount(three());
    await ready(3);
    const marked = () => places().map((el) => el.querySelector("[data-frame]")!.classList.contains("border-brand"));
    expect(barSlot).toHaveTextContent("AI changed 3 places");
    expect(barSlot).toHaveTextContent("1/3");
    expect(marked()).toEqual([true, false, false]);
    fireEvent.click(bar().getByRole("button", { name: "Next change" }));
    expect(barSlot).toHaveTextContent("2/3");
    expect(marked()).toEqual([false, true, false]);
    expect(vi.mocked(Element.prototype.scrollIntoView).mock.contexts.at(-1)).toBe(place(2, 3));
    fireEvent.click(bar().getByRole("button", { name: "Previous change" }));
    fireEvent.click(bar().getByRole("button", { name: "Previous change" }));
    expect(barSlot).toHaveTextContent("3/3");
  });

  it("applying waits for the server with only that place's buttons off, then the place after it is the current one", async () => {
    const { server } = mount(three());
    await ready(3);
    fireEvent.click(bar().getByRole("button", { name: "Next change" }));
    button(place(2, 3), "Apply").focus();
    fireEvent.click(button(place(2, 3), "Apply"));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    expect(server.actions[0]).toMatchObject({ action: "apply", ids: ["s2"] });
    for (const name of ["Apply", "Cancel", "Regenerate"]) expect(button(place(2, 3), name)).toBeDisabled();
    expect(button(place(1, 3), "Apply")).toBeEnabled();
    expect(bar().getByRole("button", { name: "Apply all" })).toBeDisabled();
    expect(JSON.stringify(editor.document)).toContain("second old text");
    const kept = [place(1, 3), place(3, 3)];
    server.actions[0]!.answer();
    await waitFor(() => expect(places()).toHaveLength(2));
    expect(places()).toEqual(kept);
    expect(barSlot).toHaveTextContent("2/2");
    expect(place(2, 2)).toHaveTextContent("third");
    expect(place(2, 2).querySelector("[data-frame]")).toHaveClass("border-brand");
    await waitFor(() => expect(place(2, 2)).toHaveFocus());
  });

  it("deciding an earlier place doesn't move the current one", async () => {
    const { server } = mount(three());
    await ready(3);
    fireEvent.click(bar().getByRole("button", { name: "Next change" }));
    // Decided in another tab.
    server.list = [rewrite(2), rewrite(3)];
    act(() => void editor.updateBlock("b1", { content: "first new text" }));
    await waitFor(() => expect(barSlot).toHaveTextContent("1/2"));
    expect(place(1, 2).querySelector("[data-frame]")).toHaveClass("border-brand");
    expect(place(1, 2)).toHaveTextContent("second");
  });

  it("apply all sends every place; the ones that weren't written are counted and stay", async () => {
    const { server } = mount(three());
    await ready(3);
    fireEvent.click(bar().getByRole("button", { name: "Apply all" }));
    await waitFor(() => expect(server.actions[0]?.ids).toEqual(["s1", "s2", "s3"]));
    server.actions[0]!.answer([{ id: "s1", ok: true }, { id: "s2", ok: false, code: "busy" }, { id: "s3", ok: false, code: "failed" }]);
    expect(await screen.findByText("2 couldn't be applied.")).toBeInTheDocument();
    await ready(2);
  });

  it("apply all in three answers: each one shows at once, and nothing can be pressed until the last", async () => {
    const { server } = mount(three());
    await ready(3);
    fireEvent.click(bar().getByRole("button", { name: "Apply all" }));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    server.actions[0]!.answer([{ id: "s1", ok: true }]);
    await waitFor(() => expect(places()).toHaveLength(2));
    expect(server.actions[1]!.ids).toEqual(["s2", "s3"]);
    for (const name of ["Apply all", "Cancel all"]) expect(bar().getByRole("button", { name })).toBeDisabled();
    for (const el of places()) for (const name of ["Apply", "Cancel", "Regenerate"]) expect(button(el, name)).toBeDisabled();
    server.actions[1]!.answer([{ id: "s2", ok: true }]);
    await waitFor(() => expect(places()).toHaveLength(1));
    expect(server.actions[2]!.ids).toEqual(["s3"]);
    expect(button(place(1, 1), "Apply")).toBeDisabled();
    server.actions[2]!.answer();
    await waitFor(() => expect(places()).toHaveLength(0));
    expect(server.actions).toHaveLength(3);
    expect(screen.queryByText(/couldn't be applied/)).toBeNull();
  });

  /** The list as the server gives it while it writes every place: empty. */
  const readWhileWriting = async (server: ReturnType<typeof stubServer>) => {
    const reads = server.reads;
    act(() => void window.dispatchEvent(new Event("visibilitychange")));
    await waitFor(() => expect(server.reads).toBeGreaterThan(reads));
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
  };
  const expectWaiting = (texts: string[]) => {
    expect(places()).toHaveLength(texts.length);
    texts.forEach((text, i) => expect(places()[i]).toHaveTextContent(text));
    for (const el of places()) for (const name of ["Apply", "Cancel", "Regenerate"]) expect(button(el, name)).toBeDisabled();
    if (texts.length < 2) return expect(barSlot).toBeEmptyDOMElement();
    expect(barSlot).toHaveTextContent(`1/${texts.length}`);
    for (const name of ["Apply all", "Cancel all"]) expect(bar().getByRole("button", { name })).toBeDisabled();
  };

  it("while it applies all, places without an outcome stay though the list leaves them out", async () => {
    const { server } = mount(three());
    await ready(3);
    fireEvent.click(bar().getByRole("button", { name: "Apply all" }));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    await readWhileWriting(server);
    expectWaiting(["first", "second", "third"]);
    const reads = server.reads;
    act(() => void editor.updateBlock("b1", { content: "first new text" } as never));
    await waitFor(() => expectWaiting(["second", "third"]));
    await act(async () => void (await new Promise((r) => setTimeout(r, REREAD_DELAY_MS + 50))));
    expect(server.reads).toBe(reads);
    server.actions[0]!.answer([{ id: "s1", ok: true }]);
    await waitFor(() => expect(server.actions).toHaveLength(2));
    await readWhileWriting(server);
    expectWaiting(["second", "third"]);
    server.actions[1]!.answer([{ id: "s2", ok: true }]);
    await waitFor(() => expect(server.actions).toHaveLength(3));
    await readWhileWriting(server);
    expectWaiting(["third"]);
    expect(server.actions.map((a) => a.ids)).toEqual([["s1", "s2", "s3"], ["s2", "s3"], ["s3"]]);
    server.actions[2]!.answer();
    await waitFor(() => expect(places()).toHaveLength(0));
    expect(document.querySelector(`.${AI_OVERLAY_TARGET_CLASS}`)).toBeNull();
    expect(screen.queryByText(/couldn't be applied/)).toBeNull();
  });

  it("a place someone else changes while it waits is no longer drawn; one refused comes back as the list has it", async () => {
    const { server } = mount(three());
    await ready(3);
    fireEvent.click(bar().getByRole("button", { name: "Apply all" }));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    await readWhileWriting(server);
    act(() => void editor.updateBlock("b2", { content: "someone else's text" } as never));
    await waitFor(() => expectWaiting(["first", "third"]));
    server.list = [rewrite(1), rewrite(2, { stale: true }), rewrite(3)];
    server.actions[0]!.answer([{ id: "s1", ok: true }, { id: "s2", ok: false, code: "changed" }]);
    await waitFor(() => expectWaiting(["third"]));
    server.actions[1]!.answer([{ id: "s3", ok: false, code: "busy" }]);
    expect(await screen.findByText("2 couldn't be applied.")).toBeInTheDocument();
    await ready(1);
    expect(places()[0]).toHaveTextContent("third");
  });

  it("one place being applied stays in its order; what is being written elsewhere isn't kept", async () => {
    const { server } = mount(three());
    await ready(3);
    fireEvent.click(button(place(2, 3), "Apply"));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    await readWhileWriting(server);
    expect(places().map((el) => button(el, "Apply").hasAttribute("disabled"))).toEqual([false, true, false]);
    expect(place(2, 3)).toHaveTextContent("second");
    server.list = [rewrite(2), rewrite(3)];
    await readWhileWriting(server);
    expect(places()).toHaveLength(2);
    expect(place(1, 2)).toHaveTextContent("second");
  });

  it("another note opened while places wait shows none of them", async () => {
    const { server, openNote } = mount(three());
    await ready(3);
    fireEvent.click(bar().getByRole("button", { name: "Apply all" }));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    await readWhileWriting(server);
    expect(places()).toHaveLength(3);
    openNote("note-2");
    await waitFor(() => expect(places()).toHaveLength(0));
    expect(barSlot).toBeEmptyDOMElement();
    expect(document.querySelector(`.${AI_OVERLAY_TARGET_CLASS}`)).toBeNull();
    server.actions[0]!.answer([{ id: "s1", ok: true }]);
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    expect(server.actions).toHaveLength(1);
    expect(places()).toHaveLength(0);
  });

  it("once every place is decided nothing is left on screen, nor in the note opened next", async () => {
    const { server, openNote } = mount(three());
    await ready(3);
    fireEvent.click(bar().getByRole("button", { name: "Apply all" }));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    const reads = server.reads;
    server.actions[0]!.answer();
    await waitFor(() => expect(server.reads).toBeGreaterThan(reads));
    const nothingLeft = () => {
      expect(places()).toHaveLength(0);
      expect(barSlot).toBeEmptyDOMElement();
      expect(document.querySelector(`.${AI_OVERLAY_TARGET_CLASS}`)).toBeNull();
    };
    await waitFor(nothingLeft);
    openNote("note-2");
    await act(async () => void (await new Promise((r) => setTimeout(r, 30))));
    nothingLeft();
  });

  it("apply all cut off by the connection: what was written is gone, the rest is counted and can be decided", async () => {
    const { server } = mount(three());
    await ready(3);
    fireEvent.click(bar().getByRole("button", { name: "Apply all" }));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    server.actions[0]!.answer([{ id: "s1", ok: true }]);
    await waitFor(() => expect(server.actions).toHaveLength(2));
    await readWhileWriting(server);
    expectWaiting(["second", "third"]);
    server.actions[1]!.disconnect();
    expect(await screen.findByText("2 couldn't be applied.")).toBeInTheDocument();
    await ready(2);
  });

  it("cancel all drops every place", async () => {
    const { server } = mount(three());
    await ready(3);
    fireEvent.click(bar().getByRole("button", { name: "Cancel all" }));
    await waitFor(() => expect(server.actions[0]).toMatchObject({ action: "drop", ids: ["s1", "s2", "s3"] }));
    server.actions[0]!.answer();
    await waitFor(() => expect(places()).toHaveLength(0));
    expect(barSlot).toBeEmptyDOMElement();
    expect(JSON.stringify(editor.document)).toContain("first old text");
  });

  it("a refused request says why and leaves the places to decide", async () => {
    const { server } = mount(three());
    await ready(3);
    fireEvent.click(button(place(1, 3), "Cancel"));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    server.actions[0]!.refuse("too_many_requests");
    expect(await screen.findByText("Too many requests. Please slow down.")).toBeInTheDocument();
    await ready(3);
  });

  it("offline, a decision is sent at once instead of waiting for the connection", async () => {
    const { server } = mount([rewrite(1)]);
    await ready(1);
    onlineManager.setOnline(false);
    try {
      fireEvent.click(button(place(1, 1), "Apply"));
      await waitFor(() => expect(server.actions).toHaveLength(1));
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("a decision that can't be sent offline says so, can be made again, and isn't sent on reconnecting", async () => {
    const { server } = mount([rewrite(1)]);
    await ready(1);
    onlineManager.setOnline(false);
    try {
      fireEvent.click(button(place(1, 1), "Apply"));
      await waitFor(() => expect(server.actions).toHaveLength(1));
      expect(button(place(1, 1), "Apply")).toBeDisabled();
      server.actions[0]!.disconnect();
      expect(await screen.findByText("Couldn't reach the server to apply this. Try again.")).toBeInTheDocument();
      await ready(1);
    } finally {
      act(() => onlineManager.setOnline(true));
    }
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
    expect(server.actions).toHaveLength(1);
    await ready(1);
  });

  it("cancelling and regenerating say so too when the server can't be reached", async () => {
    const { server } = mount([rewrite(1)]);
    await ready(1);
    fireEvent.click(button(place(1, 1), "Cancel"));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    server.actions[0]!.disconnect();
    expect(await screen.findByText("Couldn't reach the server to cancel this. Try again.")).toBeInTheDocument();
    await ready(1);
    fireEvent.click(button(place(1, 1), "Regenerate"));
    await waitFor(() => expect(server.streams).toHaveLength(1));
    server.streams[0]!.fail(new TypeError("network error"));
    expect(await screen.findByText("Couldn't reach the server to regenerate this. Try again.")).toBeInTheDocument();
    await ready(1);
  });

  it("apply all waits until every preview is on screen", async () => {
    held.text = "second new";
    mount(three());
    await waitFor(() => {
      expect(held.release.length).toBeGreaterThan(0);
      expect(button(place(1, 3), "Apply")).toBeEnabled();
      expect(button(place(3, 3), "Apply")).toBeEnabled();
    });
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
    expect(button(place(2, 3), "Apply")).toBeDisabled();
    expect(bar().getByRole("button", { name: "Apply all" })).toBeDisabled();
    act(() => held.release.forEach((release) => release()));
    await ready(3);
  });

  it.each(["docked", "phone"] as const)("after the last one is decided (%s), only a desktop puts the focus back in the editor", async (tier) => {
    stubLayoutTier(tier);
    const { server } = mount([rewrite(1)]);
    await ready(1);
    button(place(1, 1), "Cancel").focus();
    fireEvent.click(button(place(1, 1), "Cancel"));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    server.actions[0]!.answer();
    await waitFor(() => expect(places()).toHaveLength(0));
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
    if (tier === "phone") expect(document.body).toHaveFocus();
    else expect(editor.prosemirrorView.dom).toHaveFocus();
  });

  it("a decision made without the focus on its buttons doesn't move the focus", async () => {
    const { server } = mount([rewrite(1), rewrite(2)]);
    await ready(2);
    fireEvent.click(button(place(1, 2), "Cancel"));
    await waitFor(() => expect(server.actions).toHaveLength(1));
    server.actions[0]!.answer();
    await ready(1);
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
    expect(document.body).toHaveFocus();
  });

  it("a place taller than the view is scrolled to its top, any other to the middle", async () => {
    const scrollRoot = document.createElement("div");
    Object.defineProperty(scrollRoot, "clientHeight", { value: 400 });
    mount(three(), { scrollRoot });
    await ready(3);
    place(2, 3).getBoundingClientRect = () => new DOMRect(0, 0, 300, 401);
    place(3, 3).getBoundingClientRect = () => new DOMRect(0, 0, 300, 400);
    fireEvent.click(bar().getByRole("button", { name: "Next change" }));
    expect(Element.prototype.scrollIntoView).toHaveBeenLastCalledWith({ block: "start" });
    fireEvent.click(bar().getByRole("button", { name: "Next change" }));
    expect(Element.prototype.scrollIntoView).toHaveBeenLastCalledWith({ block: "center" });
  });

  it("someone else changes one passage: its marks go at once and the list is read again", async () => {
    const { server } = mount(three());
    await ready(3);
    const reads = server.reads;
    server.list = [rewrite(1), rewrite(2, { stale: true }), rewrite(3)];
    act(() => void editor.updateBlock("b2", { content: "second text by bob" }));
    expect(places()).toHaveLength(2);
    await waitFor(() => expect(server.reads).toBe(reads + 1));
    await ready(2);
    expect(barSlot).toHaveTextContent("AI changed 2 places");
  });
});

describe("generating one again", () => {
  it("shows the text as it comes, with the other places still usable, then the new suggestion", async () => {
    const { server } = mount([rewrite(1), rewrite(2)]);
    await ready(2);
    button(place(2, 2), "Regenerate").focus();
    fireEvent.click(button(place(2, 2), "Regenerate"));
    await waitFor(() => expect(server.streams).toHaveLength(1));
    expect(within(place(2, 2)).getByRole("status")).toHaveTextContent("Generating again…");
    expect(button(place(2, 2), "Stop")).toHaveFocus();
    expect(barSlot).toHaveTextContent("2/2");
    server.streams[0]!.send(AI_SSE_EVENTS.delta, { text: "second " });
    server.streams[0]!.send(AI_SSE_EVENTS.delta, { text: "newer text" });
    await waitFor(() => expect(place(2, 2)).toHaveTextContent("second newer text"));
    expect(button(place(1, 2), "Apply")).toBeEnabled();
    fireEvent.click(bar().getByRole("button", { name: "Apply all" }));
    await waitFor(() => expect(server.actions[0]?.ids).toEqual(["s1"]));
    server.actions[0]!.answer();
    await waitFor(() => expect(places()).toHaveLength(1));
    const next = rewrite(2, { blocks: [p("b2", "second newer text")] });
    server.list = [next];
    server.streams[0]!.send(AI_SSE_EVENTS.done, { suggestion: next });
    server.streams[0]!.end();
    await ready(1);
    expect(place(1, 1)).toHaveTextContent("second oldnewer text");
    expect(place(1, 1)).toHaveFocus();
  });

  it("Stop ends the request and brings the suggestion back; it can be started again", async () => {
    const { server } = mount([rewrite(1)]);
    await ready(1);
    fireEvent.click(button(place(1, 1), "Regenerate"));
    await waitFor(() => expect(server.streams).toHaveLength(1));
    server.streams[0]!.send(AI_SSE_EVENTS.delta, { text: "half" });
    await waitFor(() => expect(place(1, 1)).toHaveTextContent("half"));
    fireEvent.click(button(place(1, 1), "Stop"));
    expect(server.streams[0]!.signal.aborted).toBe(true);
    await ready(1);
    expect(place(1, 1)).toHaveTextContent("first oldnew text");
    expect(document.querySelector('[role="alert"]')).toBeNull();
    fireEvent.click(button(place(1, 1), "Regenerate"));
    await waitFor(() => expect(server.streams).toHaveLength(2));
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
    expect(button(place(1, 1), "Stop")).toBeInTheDocument();
  });

  it("started again right after Stop: the stopped one finishing leaves the new one alone", async () => {
    const { server } = mount([rewrite(1)]);
    await ready(1);
    fireEvent.click(button(place(1, 1), "Regenerate"));
    await waitFor(() => expect(server.streams).toHaveLength(1));
    const reads = server.reads;
    fireEvent.click(button(place(1, 1), "Stop"));
    fireEvent.click(button(place(1, 1), "Regenerate"));
    await waitFor(() => expect(server.streams).toHaveLength(2));
    await waitFor(() => expect(server.reads).toBeGreaterThan(reads));
    await act(async () => void (await new Promise((r) => setTimeout(r, 50))));
    // Before any text: a piece arriving would bring a lost draft back.
    expect(button(place(1, 1), "Stop")).toBeInTheDocument();
    server.streams[1]!.send(AI_SSE_EVENTS.delta, { text: "second try" });
    await waitFor(() => expect(place(1, 1)).toHaveTextContent("second try"));
    expect(server.streams[1]!.signal.aborted).toBe(false);
  });

  it("the new text is shown even if the list can't be read again", async () => {
    const { server } = mount([rewrite(1)]);
    await ready(1);
    const reads = server.reads;
    fireEvent.click(button(place(1, 1), "Regenerate"));
    await waitFor(() => expect(server.streams).toHaveLength(1));
    server.failReads = true;
    server.streams[0]!.send(AI_SSE_EVENTS.done, { suggestion: rewrite(1, { blocks: [p("b1", "first newer text")] }) });
    server.streams[0]!.end();
    await waitFor(() => expect(server.reads).toBeGreaterThan(reads));
    await ready(1);
    expect(place(1, 1)).toHaveTextContent("first oldnewer text");
  });

  it.each([
    ["an error in the stream", (s: ReturnType<typeof stubServer>) => s.streams[0]!.send(AI_SSE_EVENTS.error, { code: "upstream_error", message: "x" }), "The AI provider returned an error"],
    ["the passage changed meanwhile", (s: ReturnType<typeof stubServer>) => s.streams[0]!.send(AI_SSE_EVENTS.error, { code: "changed", message: "x" }), "The original text has changed since this was opened."],
    ["a stream that breaks off", (s: ReturnType<typeof stubServer>) => s.streams[0]!.end(), "Something went wrong. Please try again."],
  ])("%s: says so and keeps the earlier suggestion", async (_name, fail, text) => {
    const { server } = mount([rewrite(1)]);
    await ready(1);
    const reads = server.reads;
    fireEvent.click(button(place(1, 1), "Regenerate"));
    await waitFor(() => expect(server.streams).toHaveLength(1));
    fail(server);
    expect(await screen.findByText(text)).toBeInTheDocument();
    await ready(1);
    expect(place(1, 1)).toHaveTextContent("first oldnew text");
    expect(server.reads).toBeGreaterThan(reads);
  });

  it("leaving the note ends the request", async () => {
    const { server, unmount } = mount([rewrite(1)]);
    await ready(1);
    fireEvent.click(button(place(1, 1), "Regenerate"));
    await waitFor(() => expect(server.streams).toHaveLength(1));
    unmount();
    expect(server.streams[0]!.signal.aborted).toBe(true);
  });
});

it("the AI on a selection keeps its own preview beside the suggestions", async () => {
  const { server } = mount([rewrite(1), rewrite(2)]);
  await ready(2);
  await waitFor(() => expect(session.actions).toHaveLength(1));
  selectInBlock(editor, "b2", 0, 6);
  act(() => session.open());
  act(() => session.start(REWRITE_ACTION_ID));
  await waitFor(() => expect(server.aiCalls).toHaveLength(1));
  await act(async () => {
    server.aiCalls[0]!.send(AI_SSE_EVENTS.delta, { text: "from the selection" });
    server.aiCalls[0]!.send(AI_SSE_EVENTS.done, {});
    server.aiCalls[0]!.end();
  });
  const own = await screen.findByRole("group", { name: "AI suggestion" });
  await waitFor(() => expect(own).toHaveTextContent("from the selection"));
  await ready(2);
  act(() => session.close());
  await ready(2);
});
