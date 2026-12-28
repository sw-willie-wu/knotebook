import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, fireEvent, render, screen, waitFor, within } from "@testing-library/react";
import { notifyManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { FileTextStateDto, NoteFileTextStatesDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { registerFileTextSlot } from "@/collab/file-text-slots";
import { loadFilePreview } from "@/components/file-preview/file-preview-chunk";
import { NoteFileLayer } from "./NoteFileLayer";

// The default hands out an answer in a timer of its own, a fake millisecond later.
notifyManager.setScheduler(queueMicrotask);

const NOTE = "n1";
const uploadId = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, "0")}`;
const [A, B, C] = [uploadId(1), uploadId(2), uploadId(3)];
const PENDING: FileTextStateDto = { state: "pending" };
const ENCRYPTED: FileTextStateDto = { state: "failed", reason: "encrypted" };

let states: Record<string, FileTextStateDto>;
/** The ids of each request so far. */
let asked: string[][];
/** Answers the next requests in order; the rest get `states`. */
let queue: Array<(ids: string[]) => Promise<Response>>;

// Not a real Response: reading its body takes real time, which fake timers don't wait for.
const json = (body: unknown, status = 200) => ({ ok: status < 300, status, json: () => Promise.resolve(body) }) as unknown as Response;
const answer = (ids: string[]) => json({ files: ids.flatMap((id) => (states[id] ? [{ uploadId: id, textState: states[id] }] : [])) } satisfies NoteFileTextStatesDto);
const refuse = () => Promise.resolve(json({ error: { code: "too_many_requests", message: "x" } }, 429));

beforeEach(async () => {
  await i18n.changeLanguage("en");
  vi.useFakeTimers();
  states = {};
  asked = [];
  queue = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL) => {
      const url = new URL(String(input), "http://localhost");
      if (url.pathname !== `/api/notes/${NOTE}/file-text-states`) throw new Error(`unexpected fetch: ${url.href}`);
      const ids = url.searchParams.get("ids")!.split(",");
      asked.push(ids);
      return queue.shift()?.(ids) ?? Promise.resolve(answer(ids));
    }),
  );
});
afterEach(() => {
  document.querySelectorAll("[data-test-slot]").forEach((el) => el.remove());
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const pass = (ms: number) => act(() => vi.advanceTimersByTimeAsync(ms));

function setup() {
  const editor = {};
  const addSlot = (id: string, name = `${id.slice(-1)}.pdf`) => {
    const el = document.createElement("span");
    el.dataset.testSlot = "";
    document.body.append(el);
    const unregister = registerFileTextSlot(editor, { el, id, name });
    return {
      el,
      remove: () => {
        unregister();
        el.remove();
      },
    };
  };
  const mount = () =>
    render(
      <QueryClientProvider client={new QueryClient()}>
        <NoteFileLayer editor={editor} noteId={NOTE} container={null} />
      </QueryClientProvider>,
    );
  return { addSlot, mount };
}

const markIn = (el: HTMLElement) => within(el).queryByRole("button");

describe("NoteFileLayer", () => {
  it("a note without file blocks sends no request", async () => {
    const { mount } = setup();
    mount();
    await pass(300_000);
    expect(asked).toEqual([]);
  });

  it("draws each state in its block's slot and polls only while one is pending", async () => {
    states = { [A]: PENDING, [B]: { state: "done" } };
    const { addSlot, mount } = setup();
    const [a, b, c] = [addSlot(A), addSlot(B), addSlot(C)];
    mount();
    await pass(0);
    expect(asked).toEqual([[A, B, C]]);
    expect(markIn(a.el)).toHaveAccessibleName(i18n.t("fileText.pending"));
    expect(b.el).toBeEmptyDOMElement();
    expect(c.el).toBeEmptyDOMElement();
    states[A] = { state: "done" };
    await pass(4000);
    expect(asked).toHaveLength(2);
    expect(a.el).toBeEmptyDOMElement();
    expect(screen.getByRole("status")).toHaveTextContent("Finished reading the text in 1.pdf.");
    await pass(300_000);
    expect(asked).toHaveLength(2);
  });

  it("the request after a second upload fails: the first file keeps its spinner and polling goes on", async () => {
    states = { [A]: PENDING, [B]: PENDING };
    const { addSlot, mount } = setup();
    const a = addSlot(A);
    mount();
    await pass(0);
    queue = [refuse];
    const b = addSlot(B);
    await pass(0);
    expect(asked).toEqual([[A], [A, B]]);
    expect(markIn(a.el)).not.toBeNull();
    expect(markIn(b.el)).toBeNull();
    await pass(3999);
    expect(asked).toHaveLength(2);
    await pass(1);
    expect(asked).toHaveLength(3);
    expect(markIn(b.el)).not.toBeNull();
  });

  it("the request after a second upload fails with the first file done: it is asked again all the same", async () => {
    states = { [A]: { state: "done" }, [B]: PENDING };
    const { addSlot, mount } = setup();
    addSlot(A);
    mount();
    await pass(0);
    queue = [refuse];
    const b = addSlot(B);
    await pass(0);
    expect(asked).toHaveLength(2);
    await pass(4000);
    expect(asked).toHaveLength(3);
    expect(markIn(b.el)).not.toBeNull();
  });

  it("a note's first request keeps failing: only the timer repeats it, less and less often, until the spinner appears", async () => {
    states = { [A]: PENDING };
    queue = [refuse, refuse, refuse];
    const { addSlot, mount } = setup();
    const a = addSlot(A);
    mount();
    await pass(0);
    expect(asked).toHaveLength(1);
    for (const [delay, requests] of [
      [4000, 2],
      [6000, 3],
      [9000, 4],
    ] as const) {
      await pass(delay - 1);
      expect(asked).toHaveLength(requests - 1);
      await pass(1);
      expect(asked).toHaveLength(requests);
    }
    expect(markIn(a.el)).not.toBeNull();
  });

  it("a refused request is not repeated when a block is only drawn again", async () => {
    states = { [A]: PENDING, [B]: PENDING };
    const { addSlot, mount } = setup();
    const a = addSlot(A);
    mount();
    await pass(0);
    queue = [refuse];
    addSlot(B);
    await pass(0);
    expect(asked).toHaveLength(2);
    a.remove();
    const again = addSlot(A);
    await pass(0);
    expect(asked).toHaveLength(2);
    expect(markIn(again.el)).not.toBeNull();
  });

  it("a file added while the first request is in flight is asked for, once, when that answer is in", async () => {
    states = { [A]: PENDING, [B]: PENDING };
    let release = () => {};
    queue = [(ids) => new Promise((resolve) => (release = () => resolve(answer(ids))))];
    const { addSlot, mount } = setup();
    addSlot(A);
    mount();
    await pass(0);
    const b = addSlot(B);
    await pass(0);
    expect(asked).toEqual([[A]]);
    release();
    await pass(0);
    expect(asked).toEqual([[A], [A, B]]);
    expect(markIn(b.el)).not.toBeNull();
    await pass(3999);
    expect(asked).toHaveLength(2);
  });

  it("no request once every file block is gone, not even after a failure", async () => {
    queue = [refuse];
    const { addSlot, mount } = setup();
    const a = addSlot(A);
    mount();
    await pass(0);
    a.remove();
    await pass(300_000);
    expect(asked).toHaveLength(1);
  });

  it("101 files make two requests, and are asked for no sooner than every 6 s", async () => {
    states = { [uploadId(101)]: PENDING };
    const { addSlot, mount } = setup();
    const slots = Array.from({ length: 101 }, (_, i) => addSlot(uploadId(i + 1)));
    mount();
    await pass(0);
    expect(asked.map((ids) => ids.length)).toEqual([100, 1]);
    expect(markIn(slots[100]!.el)).not.toBeNull();
    await pass(5999);
    expect(asked).toHaveLength(2);
    await pass(1);
    expect(asked).toHaveLength(4);
  });

  it("one upload in two blocks has two marks, is asked for once and announced once", async () => {
    states = { [A]: PENDING };
    const errors = vi.spyOn(console, "error");
    const { addSlot, mount } = setup();
    const [first, second] = [addSlot(A, "plan.pdf"), addSlot(A, "plan.pdf")];
    mount();
    await pass(0);
    expect(asked).toEqual([[A]]);
    expect(markIn(first.el)).not.toBeNull();
    expect(markIn(second.el)).not.toBeNull();
    states[A] = ENCRYPTED;
    await pass(4000);
    expect(screen.getByRole("status").textContent!.match(/plan\.pdf/g)).toHaveLength(1);
    second.remove();
    await pass(0);
    expect(markIn(first.el)).not.toBeNull();
    expect(errors).not.toHaveBeenCalled();
    errors.mockRestore();
  });
});

describe("NoteFileLayer: having a file's text read again from the file viewer", () => {
  async function open(editable: boolean, post = json({ textState: PENDING })) {
    vi.useRealTimers();
    states = { [A]: ENCRYPTED };
    const posts: Array<{ url: string; body: unknown }> = [];
    const answered = vi.mocked(fetch).getMockImplementation()!;
    vi.mocked(fetch).mockImplementation((input, init) => {
      if (init?.method === "POST") {
        posts.push({ url: String(input), body: init.body });
        if (post.ok) states[A] = PENDING;
        return Promise.resolve(post);
      }
      if (String(input).startsWith("/api/uploads/")) return Promise.resolve(new Response("a,1", { status: 206, headers: { "content-type": "text/plain; charset=utf-8", "content-range": "bytes 0-2/3" } }));
      return answered(input, init);
    });
    await loadFilePreview();
    const editor = {};
    const container = document.createElement("div");
    container.dataset.testSlot = "";
    container.innerHTML = `<div class="bn-block-content" data-content-type="file"><div class="bn-file-name"><a href="/api/uploads/${A}">data.csv</a></div></div>`;
    const el = document.createElement("span");
    container.append(el);
    document.body.append(container);
    registerFileTextSlot(editor, { el, id: A, name: "data.csv" });
    render(
      <QueryClientProvider client={new QueryClient()}>
        <NoteFileLayer editor={editor} noteId={NOTE} container={container} editable={editable} />
      </QueryClientProvider>,
    );
    await waitFor(() => expect(markIn(el)).not.toBeNull());
    fireEvent.click(container.querySelector("a")!, { button: 0 });
    const dialog = await screen.findByRole("dialog", { name: "data.csv" });
    expect(dialog).toHaveTextContent(i18n.t("fileText.failed.encrypted"));
    return { posts, dialog, retry: () => within(dialog).queryByRole("button", { name: "Retry" }) };
  }

  it("in a note the person can edit: sends it, asks for the states again and shows the file as being read", async () => {
    const { posts, dialog, retry } = await open(true);
    fireEvent.click(retry()!);
    await waitFor(() => expect(dialog).toHaveTextContent(i18n.t("fileText.pending")));
    expect(posts).toEqual([{ url: `/api/uploads/${A}/text-retry`, body: undefined }]);
    expect(asked).toEqual([[A], [A]]);
    expect(retry()).toBeNull();
  });

  it("a refused retry asks for the states too", async () => {
    const { retry } = await open(true, json({ error: { code: "text_retry_unavailable", message: "x" } }, 409));
    fireEvent.click(retry()!);
    await waitFor(() => expect(asked).toEqual([[A], [A]]));
  });

  it("has no button in a read-only note", async () => {
    const { retry } = await open(false);
    expect(retry()).toBeNull();
  });
});
