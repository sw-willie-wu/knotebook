import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { BlockNoteEditor } from "@blocknote/core";
import { blocksToYXmlFragment, withCollaboration } from "@blocknote/core/yjs";
import { QueryClient } from "@tanstack/react-query";
import { COLLAB_CLOSE_NOTE_DELETED, COLLAB_CLOSE_REVOKED, YDOC_FRAGMENT, type UploadResponseDto } from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import { insertInlineImages } from "@/collab/cell-image/insert";
import { asUndoStep } from "@/collab/columns/undo-step";
import { COLLAB_CLOSE_CLIENT_OUTDATED } from "@/collab/connection";
import { noteSchema } from "@/collab/schema";
import { collabUndoManager } from "@/collab/undo";
import { cellImagePositions, tableWithImages } from "@/test/cell-image-fixtures";
import { textPos, type AnyEditor } from "@/test/columns-fixtures";
import { FakeXhr, installFakeXhr, lastXhr } from "@/test/fake-xhr";
import type { PrecheckCtx } from "./precheck";

interface FakeProvider {
  configuration: { token: () => Promise<string>; onAuthenticated: () => void; document: Y.Doc };
  emit: (event: string, payload: unknown) => void;
  destroy: ReturnType<typeof vi.fn>;
}

const hoisted = vi.hoisted(() => ({ instances: [] as unknown[] }));

vi.mock("@hocuspocus/provider", async () => {
  const { Awareness } = await import("y-protocols/awareness");
  return {
    HocuspocusProvider: class {
      configuration: { document: Y.Doc };
      listeners = new Map<string, ((payload: unknown) => void)[]>();
      disconnect = vi.fn();
      connect = vi.fn();
      destroy = vi.fn();
      awareness: InstanceType<typeof Awareness>;
      constructor(configuration: { document: Y.Doc }) {
        this.configuration = configuration;
        this.awareness = new Awareness(configuration.document);
        hoisted.instances.push(this);
      }
      on(event: string, handler: (payload: unknown) => void) {
        this.listeners.set(event, [...(this.listeners.get(event) ?? []), handler]);
        return this;
      }
      emit(event: string, payload: unknown) {
        for (const handler of this.listeners.get(event) ?? []) handler(payload);
      }
    },
  };
});

const { acquireNoteConnection } = await import("@/collab/note-connection");
const { startUpload, retryUpload, resetUploadRunnerForTest, hasUploadRunForTest, UPLOAD_WRITE_WAIT_MS } = await import("./upload-runner");
const { createPrecheckCtxProvider } = await import("./precheck");
const store = await import("./upload-queue-store");
const rules = await import("./upload-rules");

const NOTE_A = "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa";
const NOTE_B = "bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb";
const MIB = 1_048_576;

const provider = (index: number) => hoisted.instances[index] as FakeProvider;
const providerOf = (doc: Y.Doc) => (hoisted.instances as FakeProvider[]).find((p) => p.configuration.document === doc)!;

function fakeResponse(ok: boolean, status: number, body: unknown): Response {
  return { ok, status, json: () => Promise.resolve(body) } as unknown as Response;
}

let tokenResponse: () => Promise<Response>;
let meResponse: (init?: RequestInit) => Promise<Response>;
let fetchMock: ReturnType<typeof vi.fn>;

const flush = async () => {
  for (let i = 0; i < 10; i += 1) await Promise.resolve();
};

async function connect(p: FakeProvider, role: string) {
  tokenResponse = () => Promise.resolve(fakeResponse(true, 200, { token: "jwt", role }));
  await p.configuration.token();
  p.configuration.onAuthenticated();
}

function seed(doc: Y.Doc, blocks: unknown[]) {
  const source = new Y.Doc();
  // eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote PartialBlock generic triple, repo convention
  blocksToYXmlFragment(BlockNoteEditor.create({ schema: noteSchema }), blocks as any, source.getXmlFragment(YDOC_FRAGMENT));
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(source));
}

/** Connects as an editor, loads the blocks the server would send, and finishes the first sync. */
async function writableWith(p: FakeProvider, blocks: unknown[]) {
  await connect(p, "editor");
  seed(p.configuration.document, blocks);
  p.emit("synced", { state: true });
}

/** What the tab sent to the server: a peer that applies every update of `doc`. */
function peerOf(doc: Y.Doc): Y.Doc {
  const peer = new Y.Doc();
  Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
  doc.on("update", (update: Uint8Array) => Y.applyUpdate(peer, update));
  return peer;
}

function contentOf(doc: Y.Doc, blockId: string): Y.XmlElement | undefined {
  const walk = (node: Y.XmlElement | Y.XmlFragment): Y.XmlElement | undefined => {
    for (const child of node.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName === "blockContainer" && child.getAttribute("id") === blockId) return child.get(0) as Y.XmlElement;
      const found = walk(child);
      if (found) return found;
    }
    return undefined;
  };
  return walk(doc.getXmlFragment(YDOC_FRAGMENT));
}

const videoBlock = (id = "v1", url = "") => ({ id, type: "video", props: { url } });
const response = (over: Partial<UploadResponseDto> = {}): UploadResponseDto => ({
  id: "u1",
  url: "/api/uploads/u1",
  mime: "video/mp4",
  kind: "video",
  ...over,
});

const ctxValue = (over: Partial<PrecheckCtx> = {}): PrecheckCtx => ({
  maxUploadBytes: 10 * MIB,
  maxMediaUploadBytes: 100 * MIB,
  roomBytes: null,
  ...over,
});

function fileOf(name: string, size: number): File {
  const file = new File(["x"], name);
  Object.defineProperty(file, "size", { value: size });
  return file;
}

const queued = (id: string) => store.getUploadItems().find((i) => i.id === id);
const item = (id: string) => queued(id)!;
const liveProviders = () => (hoisted.instances as FakeProvider[]).filter((p) => p.destroy.mock.calls.length === 0);

const held: { release(): void }[] = [];
const hold = (noteId: string) => {
  const handle = acquireNoteConnection(noteId, { kind: "editor", onUnauthorized: () => {} });
  held.push(handle);
  return handle;
};

/** The note open in an editor and synced: a retry finds the block at once instead of waiting for a connection. */
async function openNote(noteId: string, blocks: unknown[] = [videoBlock()]) {
  const handle = hold(noteId);
  await writableWith(providerOf(handle.doc), blocks);
  return handle;
}

beforeEach(() => {
  hoisted.instances.length = 0;
  installFakeXhr();
  tokenResponse = () => new Promise(() => {});
  meResponse = () => new Promise(() => {});
  fetchMock = vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
    if (String(input).endsWith("/collab-token")) return tokenResponse();
    if (String(input) === "/api/auth/me") return meResponse(init);
    return new Promise(() => {});
  });
  vi.stubGlobal("fetch", fetchMock);
});

afterEach(() => {
  store.setUploadSessionExpiredHandler(undefined);
  store.setUploadUserSource(undefined);
  vi.useRealTimers();
  resetUploadRunnerForTest();
  store.resetUploadQueueForTest();
  for (const handle of held.splice(0)) handle.release();
  vi.unstubAllGlobals();
});

async function startVideo(noteId: string, over: Partial<Parameters<typeof startUpload>[0]> = {}) {
  const result = await startUpload({
    noteId,
    blockId: "v1",
    file: fileOf("clip.mp4", 2 * MIB),
    expectedUrl: "",
    precheckCtx: async () => ctxValue(),
    ...over,
  });
  if (!result.ok) throw new Error("refused");
  return result.id;
}

describe("startUpload / the background write", () => {
  it("an upload started in note A finishes after the person moved to note B: A's block gets the URL and A's connection is closed after the write", async () => {
    const editorA = acquireNoteConnection(NOTE_A, { kind: "editor", onUnauthorized: () => {} });
    const docA = editorA.doc;
    await writableWith(providerOf(docA), [videoBlock()]);
    const peer = peerOf(docA);

    const id = await startVideo(NOTE_A);
    editorA.release();
    hold(NOTE_B);
    expect(providerOf(docA).destroy).not.toHaveBeenCalled();

    lastXhr().respond(201, response());
    await flush();

    expect(queued(id)).toBeUndefined();
    expect(hasUploadRunForTest(id)).toBe(false);
    expect(contentOf(peer, "v1")?.getAttribute("url")).toBe("/api/uploads/u1");
    expect(contentOf(peer, "v1")?.getAttribute("name")).toBe("clip.mp4");
    expect(providerOf(docA).destroy).toHaveBeenCalledTimes(1);
  });

  it("reopening A during the upload reuses the queue's connection and the open editor sees the write", async () => {
    const first = acquireNoteConnection(NOTE_A, { kind: "editor", onUnauthorized: () => {} });
    await writableWith(provider(0), [videoBlock()]);
    await startVideo(NOTE_A);
    first.release();

    const again = hold(NOTE_A);
    expect(hoisted.instances).toHaveLength(1);
    expect(again.doc).toBe(first.doc);

    lastXhr().respond(201, response());
    await flush();
    expect(contentOf(again.doc, "v1")?.getAttribute("url")).toBe("/api/uploads/u1");
    expect(provider(0).destroy).not.toHaveBeenCalled();
  });

  it("a second file picked for the same block replaces the first: the first stops, the newer file is written (not unplaced)", async () => {
    const editor = hold(NOTE_A);
    await writableWith(provider(0), [videoBlock("v1", "/api/uploads/old")]);
    const first = await startVideo(NOTE_A, { expectedUrl: "/api/uploads/old" });
    const firstXhr = lastXhr();
    const second = await startVideo(NOTE_A, { expectedUrl: "/api/uploads/old", file: fileOf("take2.mp4", 2 * MIB) });

    expect(firstXhr.aborted).toBe(true);
    expect(queued(first)).toBeUndefined();
    expect(hasUploadRunForTest(first)).toBe(false);
    lastXhr().respond(201, response({ id: "u2", url: "/api/uploads/u2" }));
    await flush();

    expect(queued(second)).toBeUndefined();
    expect(store.getUploadItems()).toEqual([]);
    expect(contentOf(editor.doc, "v1")?.getAttribute("url")).toBe("/api/uploads/u2");
  });

  it("the same block id in another note is a different block: both uploads keep running", async () => {
    hold(NOTE_A);
    hold(NOTE_B);
    const inA = await startVideo(NOTE_A);
    const inB = await startVideo(NOTE_B);
    expect(queued(inA)?.status).toBe("uploading");
    expect(queued(inB)?.status).toBe("uploading");
  });

  it("a refused replacement leaves the running upload untouched", async () => {
    hold(NOTE_A);
    const first = await startVideo(NOTE_A, { expectedUrl: "/api/uploads/old" });
    const firstXhr = lastXhr();
    const refused = await startUpload({
      noteId: NOTE_A,
      blockId: "v1",
      file: fileOf("huge.mp4", 500 * MIB),
      expectedUrl: "/api/uploads/old",
      precheckCtx: async () => ctxValue(),
      recordRefusal: false,
    });
    expect(refused.ok).toBe(false);
    expect(firstXhr.aborted).toBe(false);
    expect(queued(first)?.status).toBe("uploading");
    expect(hasUploadRunForTest(first)).toBe(true);
  });

  it("an accepted replacement whose check outlasts the first upload's write: it expects the URL written meanwhile and is written, not unplaced", async () => {
    const editor = hold(NOTE_A);
    await writableWith(provider(0), [videoBlock("v1", "/api/uploads/old")]);
    await startVideo(NOTE_A, { expectedUrl: "/api/uploads/old" });
    const firstXhr = lastXhr();
    let answer!: (ctx: PrecheckCtx) => void;
    const second = startUpload({
      noteId: NOTE_A,
      blockId: "v1",
      file: fileOf("take2.mp4", 2 * MIB),
      expectedUrl: () => contentOf(editor.doc, "v1")?.getAttribute("url") ?? "",
      precheckCtx: () => new Promise((resolve) => (answer = resolve)),
    });

    firstXhr.respond(201, response());
    await flush();
    expect(contentOf(editor.doc, "v1")?.getAttribute("url")).toBe("/api/uploads/u1");

    answer(ctxValue());
    const started = await second;
    if (!started.ok) throw new Error("refused");
    expect(queued(started.id)?.expectedUrl).toBe("/api/uploads/u1");
    lastXhr().respond(201, response({ id: "u2", url: "/api/uploads/u2" }));
    await flush();
    expect(contentOf(editor.doc, "v1")?.getAttribute("url")).toBe("/api/uploads/u2");
    expect(store.getUploadItems()).toEqual([]);
  });

  it("a newer accepted file removes the block's older refusal, failure and unplaced items; other blocks keep theirs", async () => {
    hold(NOTE_A);
    await startUpload({ noteId: NOTE_A, blockId: "v1", file: fileOf("huge.mp4", 500 * MIB), expectedUrl: "", precheckCtx: async () => ctxValue() });
    store.putUpload({ id: "old-unplaced", noteId: NOTE_A, blockId: "v1", fileName: "a.mp4", size: 1, loaded: 1, expectedUrl: "", status: "unplaced" });
    store.putUpload({ id: "old-failed", noteId: NOTE_A, blockId: "v1", fileName: "b.mp4", size: 1, loaded: 0, expectedUrl: "", status: "failed", error: new ApiFail(0, "upload_interrupted", "x") });
    store.putUpload({ id: "elsewhere", noteId: NOTE_A, blockId: "v2", fileName: "c.mp4", size: 1, loaded: 1, expectedUrl: "", status: "unplaced" });
    expect(store.getUploadItems().filter((i) => i.blockId === "v1")).toHaveLength(3);

    const id = await startVideo(NOTE_A);

    expect(store.getUploadItems().map((i) => i.id).sort()).toEqual(["elsewhere", id].sort());
  });

  it("the block deleted during the upload -> unplaced, nothing written", async () => {
    const editor = hold(NOTE_A);
    await writableWith(provider(0), [{ id: "p1", type: "paragraph", content: "x" }, videoBlock()]);
    const id = await startVideo(NOTE_A);

    const group = editor.doc.getXmlFragment(YDOC_FRAGMENT).get(0) as Y.XmlElement;
    group.delete(1, 1);
    lastXhr().respond(201, response());
    await flush();

    expect(item(id).status).toBe("unplaced");
    expect(contentOf(editor.doc, "v1")).toBeUndefined();
  });

  it("the block's URL changed meanwhile -> unplaced, the other URL is kept", async () => {
    const editor = hold(NOTE_A);
    await writableWith(provider(0), [videoBlock()]);
    const id = await startVideo(NOTE_A);

    contentOf(editor.doc, "v1")!.setAttribute("url", "https://example.com/other.mp4");
    lastXhr().respond(201, response());
    await flush();

    expect(item(id).status).toBe("unplaced");
    expect(contentOf(editor.doc, "v1")?.getAttribute("url")).toBe("https://example.com/other.mp4");
  });

  it("access revoked during the upload (whenWritable rejected) -> failed without a retry, connection released at once", async () => {
    const editor = acquireNoteConnection(NOTE_A, { kind: "editor", onUnauthorized: () => {} });
    const p = provider(0);
    await writableWith(p, [videoBlock()]);
    const id = await startVideo(NOTE_A);
    editor.release();

    p.emit("close", { event: { code: 1000, reason: COLLAB_CLOSE_REVOKED } });
    p.emit("close", { event: { code: 1006, reason: "" } });
    tokenResponse = () => Promise.resolve(fakeResponse(true, 200, { token: "jwt", role: "none" }));
    await p.configuration.token();

    lastXhr().respond(201, response());
    await flush();

    expect(item(id)).toMatchObject({ status: "failed", error: { code: "upload_write_rejected" } });
    expect(rules.isUploadRetryable(item(id))).toBe(false);
    expect(hasUploadRunForTest(id)).toBe(false);
    expect(p.destroy).toHaveBeenCalledTimes(1);
    expect(contentOf(p.configuration.document, "v1")?.getAttribute("url")).toBe("");
  });

  it.each([
    ["the note was deleted", COLLAB_CLOSE_NOTE_DELETED, "upload_write_deleted"],
    ["the tab is out of date", COLLAB_CLOSE_CLIENT_OUTDATED, "upload_write_outdated"],
  ])("a write refused because %s gets its own message, without a retry", async (_case, reason, code) => {
    const editor = acquireNoteConnection(NOTE_A, { kind: "editor", onUnauthorized: () => {} });
    const p = provider(0);
    await writableWith(p, [videoBlock()]);
    const id = await startVideo(NOTE_A);
    editor.release();
    p.emit("close", { event: { code: 1000, reason } });

    lastXhr().respond(201, response());
    await flush();

    expect(item(id)).toMatchObject({ status: "failed", error: { code } });
    expect(rules.isUploadRetryable(item(id))).toBe(false);
    expect(hasUploadRunForTest(id)).toBe(false);
    expect(p.destroy).toHaveBeenCalledTimes(1);
  });

  it("a refusal the server will repeat (415) has no retry and drops the file", async () => {
    const id = await startVideo(NOTE_A);
    lastXhr().respond(415, { error: { code: "unsupported_media_type", message: "x" } });
    await flush();
    expect(item(id)).toMatchObject({ status: "failed", error: { status: 415 } });
    expect(rules.isUploadRetryable(item(id))).toBe(false);
    expect(hasUploadRunForTest(id)).toBe(false);
    await retryUpload(id);
    expect(FakeXhr.instances).toHaveLength(1);
  });

  it("the write waits at most UPLOAD_WRITE_WAIT_MS: timed out -> failed as interrupted (not as lost access); a retry repeats only the write on a reopened connection", async () => {
    vi.useFakeTimers();
    const id = await startVideo(NOTE_A);
    const p = provider(0);
    expect(item(id).stored).toBeUndefined();
    lastXhr().respond(201, response());
    await vi.advanceTimersByTimeAsync(UPLOAD_WRITE_WAIT_MS);

    expect(item(id)).toMatchObject({ status: "failed", error: { code: "upload_interrupted" }, stored: true });
    expect(rules.isUploadRetryable(item(id))).toBe(true);
    expect(hasUploadRunForTest(id)).toBe(true);
    expect(p.destroy).toHaveBeenCalledTimes(1);

    const xhrs = FakeXhr.instances.length;
    await retryUpload(id);
    expect(item(id).status).toBe("writing");
    expect(hoisted.instances).toHaveLength(2);
    await writableWith(provider(1), [videoBlock()]);
    await vi.advanceTimersByTimeAsync(0);

    expect(FakeXhr.instances).toHaveLength(xhrs);
    expect(queued(id)).toBeUndefined();
    expect(contentOf(provider(1).configuration.document, "v1")?.getAttribute("url")).toBe("/api/uploads/u1");
  });

  it("progress updates the item's loaded bytes, scaled to the file size", async () => {
    const id = await startVideo(NOTE_A);
    lastXhr().progress(500, 1000);
    expect(item(id)).toMatchObject({ status: "uploading", loaded: MIB });
    expect(store.uploadQueueSummary(store.getUploadItems())).toEqual({ active: 1, percent: 50 });
  });

  it("a pre-check refusal sends no request, opens no connection and records a failed item with the reason", async () => {
    const result = await startUpload({
      noteId: NOTE_A,
      blockId: "v1",
      file: fileOf("big.mp4", 200 * MIB),
      expectedUrl: "",
      precheckCtx: async () => ctxValue(),
    });
    expect(result).toMatchObject({ ok: false, result: { reason: "tooLarge" } });
    expect(FakeXhr.instances).toHaveLength(0);
    expect(hoisted.instances).toHaveLength(0);
    expect(store.getUploadItems()).toEqual([
      expect.objectContaining({ status: "failed", blockId: "v1", precheck: expect.objectContaining({ reason: "tooLarge" }) }),
    ]);
  });

  it("recordRefusal: false records nothing", async () => {
    const result = await startUpload({
      noteId: NOTE_A,
      blockId: "v1",
      file: fileOf("doc.pdf", 20 * MIB),
      expectedUrl: "https://example.com/old.pdf",
      precheckCtx: async () => ctxValue(),
      recordRefusal: false,
    });
    expect(result.ok).toBe(false);
    expect(FakeXhr.instances).toHaveLength(0);
    expect(store.getUploadItems()).toEqual([]);
  });
});

describe("reporting a finished upload for the bell", () => {
  const FINISHED = "/api/uploads/u1/finished";
  const reports = () => fetchMock.mock.calls.filter(([input]) => String(input) === FINISHED);

  it("reports when the person left the note before the write, with the block id", async () => {
    const editor = acquireNoteConnection(NOTE_A, { kind: "editor", onUnauthorized: () => {} });
    await writableWith(providerOf(editor.doc), [videoBlock()]);
    const peer = peerOf(editor.doc);
    const id = await startVideo(NOTE_A);
    editor.release();

    lastXhr().respond(201, response());
    await flush();

    expect(contentOf(peer, "v1")?.getAttribute("url")).toBe("/api/uploads/u1");
    expect(queued(id)).toBeUndefined();
    expect(reports()).toHaveLength(1);
    const init = reports()[0]![1] as RequestInit;
    expect(init.method).toBe("POST");
    expect(JSON.parse(String(init.body))).toEqual({ blockId: "v1" });
  });

  it("reports when the note was never open in this tab", async () => {
    await startVideo(NOTE_A);
    await writableWith(provider(0), [videoBlock()]);
    lastXhr().respond(201, response());
    await flush();
    expect(reports()).toHaveLength(1);
  });

  it("doesn't report while an editor of the note is attached at the write", async () => {
    const editor = hold(NOTE_A);
    await writableWith(provider(0), [videoBlock()]);
    await startVideo(NOTE_A);
    lastXhr().respond(201, response());
    await flush();
    expect(contentOf(editor.doc, "v1")?.getAttribute("url")).toBe("/api/uploads/u1");
    expect(reports()).toEqual([]);
  });

  it("an editor that came back before the write counts as on screen", async () => {
    const first = acquireNoteConnection(NOTE_A, { kind: "editor", onUnauthorized: () => {} });
    await writableWith(provider(0), [videoBlock()]);
    await startVideo(NOTE_A);
    first.release();
    hold(NOTE_A);
    lastXhr().respond(201, response());
    await flush();
    expect(reports()).toEqual([]);
  });

  it("doesn't report a file that wasn't placed", async () => {
    const editor = acquireNoteConnection(NOTE_A, { kind: "editor", onUnauthorized: () => {} });
    await writableWith(providerOf(editor.doc), [videoBlock()]);
    const id = await startVideo(NOTE_A);
    contentOf(editor.doc, "v1")!.setAttribute("url", "https://example.com/other.mp4");
    editor.release();
    lastXhr().respond(201, response());
    await flush();
    expect(item(id).status).toBe("unplaced");
    expect(reports()).toEqual([]);
  });

  it("a failed report is silent: no retry, nothing left in the queue, no unhandled rejection", async () => {
    const unhandled = vi.fn();
    window.addEventListener("unhandledrejection", unhandled);
    process.on("unhandledRejection", unhandled);
    try {
      for (const answer of [() => Promise.reject(new TypeError("Failed to fetch")), () => Promise.resolve(fakeResponse(false, 500, { error: { code: "internal", message: "x" } }))]) {
        fetchMock.mockClear();
        fetchMock.mockImplementation((input: RequestInfo | URL) => {
          if (String(input).endsWith("/collab-token")) return tokenResponse();
          if (String(input) === FINISHED) return answer();
          return new Promise(() => {});
        });
        const id = await startVideo(NOTE_A);
        await writableWith(liveProviders()[0]!, [videoBlock()]);
        lastXhr().respond(201, response());
        await flush();
        await new Promise((resolve) => setTimeout(resolve, 0));
        expect(queued(id)).toBeUndefined();
        expect(store.getUploadItems()).toEqual([]);
        expect(reports()).toHaveLength(1);
      }
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("unhandledrejection", unhandled);
      process.off("unhandledRejection", unhandled);
    }
  });
});

describe("sign-out (401)", () => {
  it("an upload 401 tells the app once, though it stops two uploads", async () => {
    const expired = vi.fn();
    store.setUploadSessionExpiredHandler(expired);
    await startVideo(NOTE_A);
    const firstXhr = lastXhr();
    await startVideo(NOTE_B, { blockId: "v2" });

    firstXhr.respond(401, { error: { code: "unauthorized", message: "x" } });
    await flush();
    expect(expired).toHaveBeenCalledTimes(1);
  });

  it("the queue's token 401 tells the app once, though both holders of the connection report it", async () => {
    const expired = vi.fn();
    store.setUploadSessionExpiredHandler(expired);
    await startVideo(NOTE_A);
    await startVideo(NOTE_A, { blockId: "v2" });
    tokenResponse = () => Promise.resolve(fakeResponse(false, 401, { error: { code: "unauthorized", message: "x" } }));
    await expect(provider(0).configuration.token()).rejects.toThrow();
    await flush();
    expect(expired).toHaveBeenCalledTimes(1);
  });

  it("sign-out also stops an item waiting to write, and drops every run", async () => {
    const writing = await startVideo(NOTE_A);
    lastXhr().respond(201, response());
    await flush();
    expect(item(writing).status).toBe("writing");
    const uploading = await startVideo(NOTE_B, { blockId: "v2" });

    lastXhr().respond(401, { error: { code: "unauthorized", message: "x" } });
    await flush();

    for (const id of [writing, uploading]) {
      expect(item(id)).toMatchObject({ status: "failed", error: { status: 401 } });
      expect(hasUploadRunForTest(id)).toBe(false);
    }
    expect(provider(0).destroy).toHaveBeenCalledTimes(1);
  });

  it("a 401 while an item waits to write is not overwritten by the released wait's rejection", async () => {
    const id = await startVideo(NOTE_A);
    lastXhr().respond(201, response());
    await flush();
    expect(item(id).status).toBe("writing");

    tokenResponse = () => Promise.resolve(fakeResponse(false, 401, { error: { code: "unauthorized", message: "x" } }));
    await expect(provider(0).configuration.token()).rejects.toThrow();
    await flush();

    expect(item(id)).toMatchObject({ status: "failed", error: { status: 401, code: "unauthorized" } });
  });

  it("an upload answered 401 fails every running upload with the signed-out error, aborts the others and offers no retry", async () => {
    const first = await startVideo(NOTE_A);
    const firstXhr = lastXhr();
    const second = await startVideo(NOTE_B, { blockId: "v2" });
    const secondXhr = lastXhr();

    firstXhr.respond(401, { error: { code: "unauthorized", message: "x" } });
    await flush();

    for (const id of [first, second]) {
      expect(item(id)).toMatchObject({ status: "failed", error: { status: 401, code: "unauthorized" } });
      expect(rules.isUploadRetryable(item(id))).toBe(false);
    }
    expect(secondXhr.aborted).toBe(true);
    await retryUpload(first);
    expect(FakeXhr.instances).toHaveLength(2);
    expect(item(first).status).toBe("failed");
  });

  it("the queue's connection reporting 401 (its token request) fails running uploads the same way", async () => {
    const id = await startVideo(NOTE_A);
    tokenResponse = () => Promise.resolve(fakeResponse(false, 401, { error: { code: "unauthorized", message: "x" } }));
    await expect(provider(0).configuration.token()).rejects.toThrow();
    await flush();

    expect(item(id)).toMatchObject({ status: "failed", error: { status: 401 } });
    expect(lastXhr().aborted).toBe(true);
    expect(provider(0).destroy).toHaveBeenCalledTimes(1);
  });
});

describe("after upload_interrupted", () => {
  it("the refetched usage shows less room than the file: noRoom recorded, no retry, no second request", async () => {
    const ctx = vi.fn().mockResolvedValueOnce(ctxValue({ roomBytes: 50 * MIB })).mockResolvedValue(ctxValue({ roomBytes: MIB }));
    const id = await startVideo(NOTE_A, { precheckCtx: ctx });
    lastXhr().onerror?.();
    await flush();

    expect(ctx).toHaveBeenCalledTimes(2);
    expect(item(id)).toMatchObject({ status: "failed", precheck: { reason: "noRoom", roomBytes: MIB } });
    expect(rules.isUploadRetryable(item(id))).toBe(false);
    expect(hasUploadRunForTest(id)).toBe(false);
    await retryUpload(id);
    expect(FakeXhr.instances).toHaveLength(1);
  });

  it("with enough room it is retryable, and retryUpload checks again with fresh values before sending", async () => {
    let answer: (ctx: PrecheckCtx) => void = () => {};
    const ctx = vi
      .fn<() => Promise<PrecheckCtx>>()
      .mockResolvedValueOnce(ctxValue({ roomBytes: 50 * MIB }))
      .mockResolvedValueOnce(ctxValue({ roomBytes: 50 * MIB }))
      .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    await openNote(NOTE_A);
    const id = await startVideo(NOTE_A, { precheckCtx: ctx });
    lastXhr().onerror?.();
    await flush();
    expect(item(id)).toMatchObject({ status: "failed", error: { code: "upload_interrupted" } });
    expect(item(id).precheck).toBeUndefined();
    expect(rules.isUploadRetryable(item(id))).toBe(true);

    const retried = retryUpload(id);
    await flush();
    expect(ctx).toHaveBeenCalledTimes(3);
    expect(FakeXhr.instances).toHaveLength(1);
    answer(ctxValue({ roomBytes: 50 * MIB }));
    await retried;
    expect(FakeXhr.instances).toHaveLength(2);
    expect(item(id)).toMatchObject({ status: "uploading", loaded: 0 });
    expect(item(id).error).toBeUndefined();
  });

  it("a retry whose fresh check refuses keeps the item failed with the reason and sends nothing", async () => {
    const ctx = vi
      .fn<() => Promise<PrecheckCtx>>()
      .mockResolvedValueOnce(ctxValue())
      .mockResolvedValueOnce(ctxValue())
      .mockResolvedValue(ctxValue({ roomBytes: 0 }));
    const id = await startVideo(NOTE_A, { precheckCtx: ctx });
    lastXhr().onerror?.();
    await flush();
    await retryUpload(id);
    expect(FakeXhr.instances).toHaveLength(1);
    expect(item(id)).toMatchObject({ status: "failed", precheck: { reason: "noRoom" } });
    expect(item(id).error).toBeUndefined();
    expect(rules.isUploadRetryable(item(id))).toBe(false);
  });

  it("a provider whose fetches fail: retryable, and no unhandled rejection", async () => {
    const unhandled = vi.fn();
    window.addEventListener("unhandledrejection", unhandled);
    process.on("unhandledRejection", unhandled);
    try {
      fetchMock.mockImplementation((input: RequestInfo | URL) => {
        if (String(input).endsWith("/collab-token")) return tokenResponse();
        return Promise.reject(new TypeError("Failed to fetch"));
      });
      const precheckCtx = createPrecheckCtxProvider(new QueryClient(), { groupId: null, canViewUsage: true });
      const id = await startVideo(NOTE_A, { precheckCtx });
      lastXhr().onerror?.();
      await flush();
      await new Promise((resolve) => setTimeout(resolve, 0));

      expect(item(id)).toMatchObject({ status: "failed", error: { code: "upload_interrupted" } });
      expect(rules.isUploadRetryable(item(id))).toBe(true);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("unhandledrejection", unhandled);
      process.off("unhandledRejection", unhandled);
    }
  });

  it("a provider that rejects outright is treated as unknown room, never as a rejection of startUpload", async () => {
    const id = await startVideo(NOTE_A, { precheckCtx: () => Promise.reject(new Error("boom")) });
    expect(item(id).status).toBe("uploading");
  });
});

describe("clearUploadQueue (sign-out or another account)", () => {
  it("stops every upload: XHRs aborted, connections closed, no file kept", async () => {
    const running = await startVideo(NOTE_A);
    const runningXhr = lastXhr();
    const retryable = await startVideo(NOTE_B, { blockId: "v2" });
    lastXhr().onerror?.();
    await flush();
    expect(rules.isUploadRetryable(item(retryable))).toBe(true);
    expect(hasUploadRunForTest(retryable)).toBe(true);

    store.clearUploadQueue();

    expect(store.getUploadItems()).toEqual([]);
    expect(runningXhr.aborted).toBe(true);
    expect(hasUploadRunForTest(running)).toBe(false);
    expect(hasUploadRunForTest(retryable)).toBe(false);
    expect((hoisted.instances as FakeProvider[]).filter((p) => p.destroy.mock.calls.length === 0)).toHaveLength(0);
    await retryUpload(retryable);
    expect(FakeXhr.instances).toHaveLength(2);
  });
});

describe("dismissUpload", () => {
  it("dismissed while a retry's re-check is pending: nothing is sent and no connection stays open", async () => {
    let answer: (ctx: PrecheckCtx) => void = () => {};
    const ctx = vi
      .fn<() => Promise<PrecheckCtx>>()
      .mockResolvedValueOnce(ctxValue())
      .mockResolvedValueOnce(ctxValue())
      .mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const id = await startVideo(NOTE_A, { precheckCtx: ctx });
    lastXhr().onerror?.();
    await flush();
    expect(rules.isUploadRetryable(item(id))).toBe(true);

    const retried = retryUpload(id);
    await flush();
    store.dismissUpload(id);
    answer(ctxValue());
    await retried;
    await flush();

    expect(FakeXhr.instances).toHaveLength(1);
    const live = (hoisted.instances as FakeProvider[]).filter((p) => p.destroy.mock.calls.length === 0);
    expect(live).toHaveLength(0);
  });

  it("drops a failed item; a running one is not dismissed", async () => {
    const running = await startVideo(NOTE_A);
    store.dismissUpload(running);
    expect(item(running).status).toBe("uploading");

    lastXhr().respond(413, { error: { code: "file_too_large", message: "x" } });
    await flush();
    expect(item(running).status).toBe("failed");
    store.dismissUpload(running);
    expect(store.getUploadItems()).toEqual([]);
    await retryUpload(running);
    expect(FakeXhr.instances).toHaveLength(1);
  });
});

describe("a retry checks the block before sending again", () => {
  async function failedIn(noteId: string) {
    const id = await startVideo(noteId);
    lastXhr().onerror?.();
    await flush();
    expect(rules.isUploadRetryable(item(id))).toBe(true);
    return id;
  }

  it("the block deleted since: nothing is sent, the item is no longer placed (not stored), and the file is let go", async () => {
    const editor = await openNote(NOTE_A, [{ id: "p1", type: "paragraph", content: "x" }, videoBlock()]);
    const id = await failedIn(NOTE_A);
    (editor.doc.getXmlFragment(YDOC_FRAGMENT).get(0) as Y.XmlElement).delete(1, 1);

    await retryUpload(id);
    await flush();
    expect(FakeXhr.instances).toHaveLength(1);
    expect(item(id)).toMatchObject({ status: "unplaced" });
    expect(item(id).stored).toBeUndefined();
    expect(item(id).retrying).toBeUndefined();
    expect(hasUploadRunForTest(id)).toBe(false);
    expect(liveProviders()).toHaveLength(1);
  });

  it("the block holding another URL since: nothing is sent and that URL is kept", async () => {
    const editor = await openNote(NOTE_A);
    const id = await failedIn(NOTE_A);
    contentOf(editor.doc, "v1")!.setAttribute("url", "https://example.com/other.mp4");

    await retryUpload(id);
    await flush();
    expect(FakeXhr.instances).toHaveLength(1);
    expect(item(id).status).toBe("unplaced");
    expect(contentOf(editor.doc, "v1")?.getAttribute("url")).toBe("https://example.com/other.mp4");
  });

  it("with the note closed, it opens the note and sends only once the first sync shows the block", async () => {
    const id = await failedIn(NOTE_A);
    const providers = hoisted.instances.length;
    const retried = retryUpload(id);
    await flush();
    expect(hoisted.instances).toHaveLength(providers + 1);
    expect(FakeXhr.instances).toHaveLength(1);
    expect(item(id).retrying).toBe(true);

    await writableWith(provider(providers), [videoBlock()]);
    await retried;
    expect(FakeXhr.instances).toHaveLength(2);
    expect(item(id)).toMatchObject({ status: "uploading" });
    expect(item(id).retrying).toBeUndefined();
  });

  it("a note that can no longer be edited fails the retry without sending", async () => {
    const id = await failedIn(NOTE_A);
    const providers = hoisted.instances.length;
    const retried = retryUpload(id);
    await flush();
    const p = provider(providers);
    p.emit("close", { event: { code: 1000, reason: COLLAB_CLOSE_REVOKED } });
    p.emit("close", { event: { code: 1006, reason: "" } });
    tokenResponse = () => Promise.resolve(fakeResponse(true, 200, { token: "jwt", role: "none" }));
    await p.configuration.token();
    await retried;
    await flush();

    expect(FakeXhr.instances).toHaveLength(1);
    expect(item(id)).toMatchObject({ status: "failed", error: { code: "upload_write_rejected" } });
    expect(liveProviders()).toHaveLength(0);
  });

  it("dismissed while the retry waits for the note: nothing is sent and the connection closes", async () => {
    const id = await failedIn(NOTE_A);
    const retried = retryUpload(id);
    await flush();
    store.dismissUpload(id);
    await retried;
    await flush();
    expect(FakeXhr.instances).toHaveLength(1);
    expect(liveProviders()).toHaveLength(0);
  });

  it("an item reported as no longer placed from the editor lets its stored file go", async () => {
    vi.useFakeTimers();
    const id = await startVideo(NOTE_A);
    lastXhr().respond(201, response());
    await vi.advanceTimersByTimeAsync(UPLOAD_WRITE_WAIT_MS);
    expect(item(id)).toMatchObject({ status: "failed", stored: true });
    store.dropUnplaceableUpload(id);
    expect(item(id).status).toBe("unplaced");
    expect(hasUploadRunForTest(id)).toBe(false);
  });
});

describe("retry guards", () => {
  it("a 429 that says when to try again: Retry sends nothing before then, and uploads once the wait is over", async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });
    await openNote(NOTE_A);
    const id = await startVideo(NOTE_A);
    lastXhr().respond(429, { error: { code: "too_many_requests", message: "x" }, retryAfterMs: 30_000 });
    await flush();
    expect(item(id)).toMatchObject({ status: "failed", retryAt: 1_030_000 });
    expect(rules.isUploadRetryable(item(id))).toBe(true);

    vi.setSystemTime(1_029_999);
    await retryUpload(id);
    await flush();
    expect(FakeXhr.instances).toHaveLength(1);
    expect(item(id).status).toBe("failed");

    vi.setSystemTime(1_030_000);
    await retryUpload(id);
    await flush();
    expect(FakeXhr.instances).toHaveLength(2);
    expect(item(id)).toMatchObject({ status: "uploading" });
    expect(item(id).retryAt).toBeUndefined();
  });

  it("a failure without retryAfterMs leaves no wait behind from an earlier one", async () => {
    vi.useFakeTimers({ now: 1_000_000, toFake: ["Date"] });
    await openNote(NOTE_A);
    const id = await startVideo(NOTE_A);
    lastXhr().respond(429, { error: { code: "too_many_requests", message: "x" }, retryAfterMs: 1_000 });
    await flush();
    vi.setSystemTime(1_001_000);
    await retryUpload(id);
    await flush();
    lastXhr().respond(503, { error: { code: "internal", message: "x" } });
    await flush();
    expect(item(id)).toMatchObject({ status: "failed", error: { status: 503 } });
    expect(item(id).retryAt).toBeUndefined();
  });

  it("the item records who was signed in when it started", async () => {
    store.setUploadUserSource(() => "alice");
    const id = await startVideo(NOTE_A);
    expect(item(id).ownerId).toBe("alice");
  });

  const me = {
    bob: () => Promise.resolve(fakeResponse(true, 200, { id: "bob" })),
    signedOut: () => Promise.resolve(fakeResponse(false, 401, { error: { code: "unauthorized", message: "x" } })),
    alice: () => Promise.resolve(fakeResponse(true, 200, { id: "alice" })),
    unreachable: () => Promise.reject(new TypeError("Failed to fetch")),
    busy: () => Promise.resolve(fakeResponse(false, 503, { error: { code: "server_busy", message: "x" } })),
  };

  it.each([
    ["another account", "bob", "notifies"],
    ["signed out", "signedOut", "notifies"],
    ["the same person", "alice", "sends"],
    ["the server unreachable", "unreachable", "unconfirmed"],
    ["the server busy", "busy", "unconfirmed"],
  ] as const)("a retry when the server now says %s (%s): %s", async (_label, answer, outcome) => {
    const sends = outcome === "sends";
    meResponse = me[answer];
    const expired = vi.fn();
    store.setUploadSessionExpiredHandler(expired);
    store.setUploadUserSource(() => "alice");
    const ctx = vi.fn(async () => ctxValue());
    if (sends) await openNote(NOTE_A);
    const id = await startVideo(NOTE_A, { precheckCtx: ctx });
    lastXhr().onerror?.();
    await flush();
    expect(rules.isUploadRetryable(item(id))).toBe(true);
    const checks = ctx.mock.calls.length;

    await retryUpload(id);
    await flush();
    expect(fetchMock.mock.calls.filter(([url]) => String(url) === "/api/auth/me")).toHaveLength(1);
    expect(FakeXhr.instances).toHaveLength(sends ? 2 : 1);
    expect(ctx.mock.calls.length).toBe(sends ? checks + 1 : checks);
    expect(expired).toHaveBeenCalledTimes(outcome === "notifies" ? 1 : 0);
    if (!sends) expect(liveProviders()).toHaveLength(0);
    if (outcome === "unconfirmed") {
      expect(item(id)).toMatchObject({ status: "failed", error: { code: "upload_session_unconfirmed" } });
      expect(rules.isUploadRetryable(item(id))).toBe(true);
      expect(hasUploadRunForTest(id)).toBe(true);
    }
    expect(item(id).retrying).toBeUndefined();
  });

  it("while the account check runs the item says it is retrying; a check that never answers gives up after 10 s, sends nothing and keeps Retry", async () => {
    vi.useFakeTimers();
    meResponse = (init) =>
      new Promise((_resolve, reject) => init?.signal?.addEventListener("abort", () => reject(new DOMException("aborted", "AbortError"))));
    store.setUploadUserSource(() => "alice");
    await openNote(NOTE_A);
    const id = await startVideo(NOTE_A);
    lastXhr().onerror?.();
    await vi.advanceTimersByTimeAsync(0);
    expect(rules.isUploadRetryable(item(id))).toBe(true);

    const retried = retryUpload(id);
    await vi.advanceTimersByTimeAsync(9_999);
    expect(item(id).retrying).toBe(true);
    expect(FakeXhr.instances).toHaveLength(1);
    await vi.advanceTimersByTimeAsync(1);
    await retried;
    expect(item(id)).toMatchObject({ status: "failed", error: { code: "upload_session_unconfirmed" } });
    expect(item(id).retrying).toBeUndefined();
    expect(FakeXhr.instances).toHaveLength(1);

    meResponse = me.alice;
    await retryUpload(id);
    await vi.advanceTimersByTimeAsync(0);
    expect(FakeXhr.instances).toHaveLength(2);
  });

  it("no one known when it started (no user source): a retry doesn't ask the server", async () => {
    await openNote(NOTE_A);
    const id = await startVideo(NOTE_A);
    expect(item(id).ownerId).toBeUndefined();
    lastXhr().onerror?.();
    await flush();
    await retryUpload(id);
    await flush();
    expect(fetchMock.mock.calls.some(([url]) => String(url) === "/api/auth/me")).toBe(false);
    expect(FakeXhr.instances).toHaveLength(2);
  });

  it("the write-only retry (file already stored) is refused the same way when another account is signed in", async () => {
    vi.useFakeTimers();
    meResponse = me.bob;
    store.setUploadUserSource(() => "alice");
    const id = await startVideo(NOTE_A);
    lastXhr().respond(201, response());
    await vi.advanceTimersByTimeAsync(UPLOAD_WRITE_WAIT_MS);
    expect(item(id)).toMatchObject({ status: "failed", error: { code: "upload_interrupted" } });
    const providers = hoisted.instances.length;

    await retryUpload(id);
    await vi.advanceTimersByTimeAsync(0);
    expect(item(id).status).toBe("failed");
    expect(hoisted.instances).toHaveLength(providers);
    expect(liveProviders()).toHaveLength(0);
  });

  it("dismissed while a write-only retry's account check is pending: no connection is opened", async () => {
    vi.useFakeTimers();
    let answer: (res: Response) => void = () => {};
    meResponse = () => new Promise((resolve) => (answer = resolve));
    store.setUploadUserSource(() => "alice");
    const id = await startVideo(NOTE_A);
    lastXhr().respond(201, response());
    await vi.advanceTimersByTimeAsync(UPLOAD_WRITE_WAIT_MS);
    expect(item(id)).toMatchObject({ status: "failed", error: { code: "upload_interrupted" } });
    const providers = hoisted.instances.length;

    const retried = retryUpload(id);
    await vi.advanceTimersByTimeAsync(0);
    store.dismissUpload(id);
    answer(fakeResponse(true, 200, { id: "alice" }));
    await retried;
    await vi.advanceTimersByTimeAsync(0);
    expect(hoisted.instances).toHaveLength(providers);
    expect(liveProviders()).toHaveLength(0);
  });

  it("dismissed while the account check is pending: nothing is sent", async () => {
    let answer: (res: Response) => void = () => {};
    meResponse = () => new Promise((resolve) => (answer = resolve));
    store.setUploadUserSource(() => "alice");
    const id = await startVideo(NOTE_A);
    lastXhr().onerror?.();
    await flush();
    const retried = retryUpload(id);
    await flush();
    store.dismissUpload(id);
    answer(fakeResponse(true, 200, { id: "alice" }));
    await retried;
    await flush();
    expect(FakeXhr.instances).toHaveLength(1);
    expect(liveProviders()).toHaveLength(0);
  });
});

describe("table-cell image uploads (items with an inlineKey)", () => {
  const FINISHED = "/api/uploads/u1/finished";
  const reports = () => fetchMock.mock.calls.filter(([input]) => String(input) === FINISHED);
  const pending = (uploadKey: string) => ({ url: "", uploadKey });
  const cellNote = (rows: Parameters<typeof tableWithImages>[0]) => [{ id: "p1", type: "paragraph", content: "x" }, tableWithImages(rows, "t1")];
  const imageResponse = (id = "u1") => response({ id, url: `/api/uploads/${id}`, mime: "image/png", kind: "image" });
  // The inline write also awaits the natural-width measurement before writing.
  const settle = async () => {
    await flush();
    await new Promise((resolve) => setTimeout(resolve, 0));
    await flush();
  };

  async function startCell(noteId: string, inlineKey: string, over: Partial<Parameters<typeof startUpload>[0]> = {}) {
    const result = await startUpload({
      noteId,
      blockId: "t1",
      inlineKey,
      file: fileOf("shot.png", MIB),
      expectedUrl: "",
      precheckCtx: async () => ctxValue(),
      ...over,
    });
    if (!result.ok) throw new Error("refused");
    return result.id;
  }

  function inlineImages(doc: Y.Doc): Y.XmlElement[] {
    const out: Y.XmlElement[] = [];
    const walk = (node: Y.XmlElement | Y.XmlFragment) => {
      for (const child of node.toArray()) {
        if (!(child instanceof Y.XmlElement)) continue;
        if (child.nodeName === "inlineImage") out.push(child);
        else walk(child);
      }
    };
    walk(doc.getXmlFragment(YDOC_FRAGMENT));
    return out;
  }
  const inlineAttrs = (doc: Y.Doc) => inlineImages(doc).map((el) => ({ url: el.getAttribute("url") ?? "", uploadKey: el.getAttribute("uploadKey") ?? "" }));

  const editors: (() => void)[] = [];
  afterEach(() => {
    while (editors.length) editors.pop()!();
  });

  /** An editor on the queue's own doc, as when the note is open: the undo manager is the real one of the collab extension. */
  function editorOn(doc: Y.Doc): AnyEditor {
    const editor = BlockNoteEditor.create(
      withCollaboration({
        schema: noteSchema,
        collaboration: { provider: { awareness: undefined }, fragment: doc.getXmlFragment(YDOC_FRAGMENT), user: { id: "u1", name: "User 1", color: "hsl(0 65% 45%)" } },
        // eslint-disable-next-line @typescript-eslint/no-explicit-any -- withCollaboration's option type requires the full schema triple
      } as any),
    ) as unknown as AnyEditor;
    const el = document.createElement("div");
    document.body.append(el);
    editor.mount(el);
    editors.push(() => {
      editor.unmount();
      el.remove();
    });
    return editor;
  }

  /** Inserts the placeholder through the editor, as one undo step, after the "a" in the first cell. */
  async function placeholderNote() {
    const handle = await openNote(NOTE_A, cellNote([["a", "b"]]));
    const editor = editorOn(handle.doc);
    expect(asUndoStep(editor, () => insertInlineImages(editor, textPos(editor, "a", 1), [{ uploadKey: "k1" }]))).toBe(true);
    expect(inlineAttrs(handle.doc)).toEqual([{ url: "", uploadKey: "k1" }]);
    return { handle, editor, manager: collabUndoManager(editor)! };
  }

  it("UR-CI1 two cells of one table uploading at once: the second doesn't cancel the first, and both are written", async () => {
    const handle = await openNote(NOTE_A, cellNote([[[pending("k1")], [pending("k2")]]]));
    const first = await startCell(NOTE_A, "k1");
    const firstXhr = lastXhr();
    const second = await startCell(NOTE_A, "k2", { file: fileOf("other.png", MIB) });
    const secondXhr = lastXhr();

    expect(firstXhr.aborted).toBe(false);
    expect(item(first)).toMatchObject({ status: "uploading", blockId: "t1", inlineKey: "k1" });
    expect(item(second)).toMatchObject({ status: "uploading", blockId: "t1", inlineKey: "k2" });

    secondXhr.respond(201, imageResponse("u2"));
    await settle();
    firstXhr.respond(201, imageResponse("u1"));
    await settle();

    expect(store.getUploadItems()).toEqual([]);
    expect(inlineAttrs(handle.doc)).toEqual([
      { url: "/api/uploads/u1", uploadKey: "" },
      { url: "/api/uploads/u2", uploadKey: "" },
    ]);
  });

  it("UR-CI2 a second file for the same placeholder replaces the first upload", async () => {
    const handle = await openNote(NOTE_A, cellNote([[[pending("k1")], "b"]]));
    const first = await startCell(NOTE_A, "k1");
    const firstXhr = lastXhr();
    const second = await startCell(NOTE_A, "k1", { file: fileOf("take2.png", MIB) });

    expect(firstXhr.aborted).toBe(true);
    expect(queued(first)).toBeUndefined();
    expect(hasUploadRunForTest(first)).toBe(false);
    lastXhr().respond(201, imageResponse("u2"));
    await settle();
    expect(queued(second)).toBeUndefined();
    expect(inlineAttrs(handle.doc)).toEqual([{ url: "/api/uploads/u2", uploadKey: "" }]);
  });

  it("UR-CI10 a cell upload and a file block upload with the same block id don't replace each other", async () => {
    hold(NOTE_A);
    const block = await startVideo(NOTE_A, { blockId: "t1" });
    const cell = await startCell(NOTE_A, "k1");
    expect(queued(block)?.status).toBe("uploading");
    expect(queued(cell)?.status).toBe("uploading");
  });

  it("UR-CI4 a retry finds the placeholder gone: nothing is sent and the item is no longer placed", async () => {
    const handle = await openNote(NOTE_A, cellNote([[[pending("k1")], "b"]]));
    const id = await startCell(NOTE_A, "k1");
    lastXhr().onerror?.();
    await flush();
    expect(rules.isUploadRetryable(item(id))).toBe(true);
    const placeholder = inlineImages(handle.doc)[0]!;
    const parent = placeholder.parent as Y.XmlElement;
    parent.delete(parent.toArray().indexOf(placeholder), 1);

    await retryUpload(id);
    await flush();
    expect(FakeXhr.instances).toHaveLength(1);
    expect(item(id).status).toBe("unplaced");
    expect(hasUploadRunForTest(id)).toBe(false);
  });

  it("UR-CI4 a retry with the placeholder still waiting sends the file again", async () => {
    await openNote(NOTE_A, cellNote([[[pending("k1")], "b"]]));
    const id = await startCell(NOTE_A, "k1");
    lastXhr().onerror?.();
    await flush();
    await retryUpload(id);
    await flush();
    expect(FakeXhr.instances).toHaveLength(2);
    expect(item(id).status).toBe("uploading");
  });

  it("UR-CI11 the measured natural width of a small image becomes the placeholder's width", async () => {
    const close = vi.fn();
    vi.stubGlobal("createImageBitmap", vi.fn(() => Promise.resolve({ width: 48, close })));
    const handle = await openNote(NOTE_A, cellNote([[[pending("k1")], "b"]]));
    await startCell(NOTE_A, "k1");
    lastXhr().respond(201, imageResponse());
    await settle();
    expect(inlineImages(handle.doc)[0]!.getAttribute("width")).toBe(48);
    expect(close).toHaveBeenCalledTimes(1);
  });

  it("UR-CI12 the run stopped while the natural width is being measured: nothing is written", async () => {
    let decode!: (bitmap: { width: number; close: () => void }) => void;
    vi.stubGlobal("createImageBitmap", vi.fn(() => new Promise((resolve) => (decode = resolve))));
    const handle = await openNote(NOTE_A, cellNote([[[pending("k1")], "b"]]));
    const id = await startCell(NOTE_A, "k1");
    lastXhr().respond(201, imageResponse());
    await settle();
    expect(item(id).status).toBe("writing");
    expect(decode).toBeTypeOf("function");

    store.clearUploadQueue();
    decode({ width: 48, close: () => {} });
    await settle();
    expect(hasUploadRunForTest(id)).toBe(false);
    expect(inlineAttrs(handle.doc)).toEqual([{ url: "", uploadKey: "k1" }]);
  });

  it("UR-CI5 the server says the file is not an image: failed with upload_not_image, no retry, the placeholder is left as it was", async () => {
    const handle = await openNote(NOTE_A, cellNote([[[pending("k1")], "b"]]));
    const id = await startCell(NOTE_A, "k1", { file: fileOf("notes.pdf", MIB) });
    lastXhr().respond(201, response({ mime: "application/pdf", kind: "file" }));
    await settle();

    expect(item(id)).toMatchObject({ status: "failed", stored: true, error: { code: "upload_not_image" } });
    expect(rules.isUploadRetryable(item(id))).toBe(false);
    expect(hasUploadRunForTest(id)).toBe(false);
    expect(inlineAttrs(handle.doc)).toEqual([{ url: "", uploadKey: "k1" }]);
  });

  it("UR-CI6 finished after the person left the note: reported for the bell with the table's block id", async () => {
    const editor = acquireNoteConnection(NOTE_A, { kind: "editor", onUnauthorized: () => {} });
    await writableWith(providerOf(editor.doc), cellNote([[[pending("k1")], "b"]]));
    const peer = peerOf(editor.doc);
    await startCell(NOTE_A, "k1");
    editor.release();

    lastXhr().respond(201, imageResponse());
    await settle();

    expect(inlineAttrs(peer)).toEqual([{ url: "/api/uploads/u1", uploadKey: "" }]);
    expect(reports()).toHaveLength(1);
    expect(JSON.parse(String((reports()[0]![1] as RequestInit).body))).toEqual({ blockId: "t1" });
  });

  it("UR-CI7 undoing the placeholder's insertion while the file is still uploading: the upload goes on, then finds nothing and is no longer placed", async () => {
    const { handle, manager } = await placeholderNote();
    const id = await startCell(NOTE_A, "k1");
    const xhr = lastXhr();

    manager.undo();
    expect(inlineAttrs(handle.doc)).toEqual([]);
    await settle();
    expect(item(id).status).toBe("uploading");
    expect(xhr.aborted).toBe(false);
    expect(hasUploadRunForTest(id)).toBe(true);

    xhr.respond(201, imageResponse());
    await settle();
    expect(item(id)).toMatchObject({ status: "unplaced", stored: true });
    expect(inlineAttrs(handle.doc)).toEqual([]);
  });

  it("UR-CI8 undo then redo before the upload finishes: the placeholder comes back with its key and gets the file", async () => {
    const { handle, editor, manager } = await placeholderNote();
    const id = await startCell(NOTE_A, "k1");

    manager.undo();
    await settle();
    manager.redo();
    expect(inlineAttrs(handle.doc)).toEqual([{ url: "", uploadKey: "k1" }]);

    lastXhr().respond(201, imageResponse());
    await settle();
    expect(queued(id)).toBeUndefined();
    expect(inlineAttrs(handle.doc)).toEqual([{ url: "/api/uploads/u1", uploadKey: "" }]);
    const pos = cellImagePositions(editor)[0]!;
    expect(editor.prosemirrorState.doc.nodeAt(pos)!.attrs.url).toBe("/api/uploads/u1");
  });

  it("UR-CI8 undo, the upload finishes, then redo: the item stays no longer placed and the placeholder comes back without a url", async () => {
    const { handle, manager } = await placeholderNote();
    const id = await startCell(NOTE_A, "k1");

    manager.undo();
    await settle();
    lastXhr().respond(201, imageResponse());
    await settle();
    expect(item(id).status).toBe("unplaced");

    manager.redo();
    await settle();
    expect(inlineAttrs(handle.doc)).toEqual([{ url: "", uploadKey: "k1" }]);
    expect(item(id).status).toBe("unplaced");
  });

  it("UR-CI9 the whole table deleted during the upload: no longer placed, nothing thrown", async () => {
    const unhandled = vi.fn();
    window.addEventListener("unhandledrejection", unhandled);
    process.on("unhandledRejection", unhandled);
    try {
      const handle = await openNote(NOTE_A, cellNote([[[pending("k1")], "b"]]));
      const id = await startCell(NOTE_A, "k1");
      (handle.doc.getXmlFragment(YDOC_FRAGMENT).get(0) as Y.XmlElement).delete(1, 1);

      lastXhr().respond(201, imageResponse());
      await settle();
      expect(item(id)).toMatchObject({ status: "unplaced", stored: true });
      expect(hasUploadRunForTest(id)).toBe(false);
      expect(inlineImages(handle.doc)).toEqual([]);
      expect(unhandled).not.toHaveBeenCalled();
    } finally {
      window.removeEventListener("unhandledrejection", unhandled);
      process.off("unhandledRejection", unhandled);
    }
  });
});
