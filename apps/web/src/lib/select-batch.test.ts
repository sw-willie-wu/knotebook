import { afterEach, describe, expect, it, vi } from "vitest";
import { waitFor } from "@testing-library/react";
import { QueryClient } from "@tanstack/react-query";
import { MAX_REUSE_COPIES, type CopiedFileRef, type FavoriteDto, type NoteDto, type ReferenceCopiesDto } from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import type { PublicLinkDto } from "@/api/public-link";
import { folderDto } from "@/test/folder-fixtures";
import { groupNote, personalNote } from "@/test/select-fixtures";
import { groupDto, memberRole } from "@/test/fixtures";
import type { DestTarget } from "@/components/sidebar/destination-level";
import type { SelectionTarget } from "@/components/sidebar/select-model";
import {
  classifyBatchError,
  copyNotesInOrder,
  deleteTargetsInOrder,
  moveNotesInOrder,
  placeTargetsInOrder,
  runSequential,
  undoPlacements,
  unfavoriteInOrder,
  type PlacedItem,
} from "./select-batch";

type Reply = Response | Promise<Response>;
interface Call {
  method: string;
  url: string;
  body: unknown;
}

function fakeResponse(status: number, body?: unknown): Response {
  return {
    ok: status >= 200 && status < 300,
    status,
    json: () => (body === undefined ? Promise.reject(new Error("no body")) : Promise.resolve(body)),
  } as unknown as Response;
}

const ok = (body?: unknown): Response => fakeResponse(body === undefined ? 204 : 200, body);
const fail = (status: number, code: string): Response => fakeResponse(status, { error: { code, message: "x" } });

/** Records each `method url body`; replies are looked up by `method url`, and an unlisted one throws (so the test goes red here). */
function stubFetch(routes: Record<string, () => Reply>): Call[] {
  const calls: Call[] = [];
  vi.stubGlobal(
    "fetch",
    vi.fn((input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = (init?.method ?? "GET").toUpperCase();
      calls.push({ method, url, body: typeof init?.body === "string" ? JSON.parse(init.body) : undefined });
      const route = routes[`${method} ${url}`];
      if (!route) throw new Error(`unexpected fetch ${method} ${url}`);
      return Promise.resolve(route());
    }),
  );
  return calls;
}

function newClient(): QueryClient {
  return new QueryClient({ defaultOptions: { queries: { retry: false } } });
}

function spyInvalidations(qc: QueryClient): string[] {
  const keys: string[] = [];
  const original = qc.invalidateQueries.bind(qc);
  vi.spyOn(qc, "invalidateQueries").mockImplementation(((filters?: { queryKey?: readonly unknown[] }) => {
    keys.push(JSON.stringify(filters?.queryKey ?? null));
    return original(filters);
  }) as QueryClient["invalidateQueries"]);
  return keys;
}

const k = (...key: unknown[]): string => JSON.stringify(key);
/** Invalidation set when the batch stops after deleting only "a" (also used by the hook-throws case). */
const SB6_STOP_KEYS = [k("folders"), k("notes"), k("trash"), k("backlinks"), k("note", "a")];
const sorted = (keys: readonly string[]): string[] => [...new Set(keys)].sort();
const notes = (...ids: string[]): NoteDto[] => ids.map((id) => personalNote({ id, title: `T-${id}` }));
const noteT = (note: NoteDto): SelectionTarget => ({ kind: "note", note });
const trashed = (note: NoteDto) => ({ target: noteT(note), trashedNoteIds: [note.id] });
const idOf = (target: SelectionTarget): string => (target.kind === "note" ? target.note.id : target.folder.id);
const del = (id: string): string => `DELETE /api/notes/${id}`;
const move = (id: string): string => `POST /api/notes/${id}/move`;
const copy = (id: string): string => `POST /api/notes/${id}/copy`;
const PERSONAL_ROOT: DestTarget = { kind: "place", space: { kind: "personal" }, folder: null };
const RND_ROOT: DestTarget = { kind: "place", space: { kind: "group", groupId: "g1", name: "R&D" }, folder: null };

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("runSequential (execution)", () => {
  it("in order: the next is not sent before the previous returns; all succeed -> three done, none skipped or stopped", async () => {
    let release!: (r: Response) => void;
    const calls = stubFetch({
      [del("a")]: () => new Promise<Response>((resolve) => { release = resolve; }),
      [del("b")]: () => ok(),
      [del("c")]: () => ok(),
    });
    const [a, b, c] = notes("a", "b", "c");
    const pending = deleteTargetsInOrder([a, b, c].map(noteT), { queryClient: newClient() });
    await waitFor(() => expect(calls).toHaveLength(1));
    await new Promise((r) => setTimeout(r, 0));
    expect(calls).toHaveLength(1);
    release(ok());
    const out = await pending;
    expect(calls.map((x) => `${x.method} ${x.url}`)).toEqual([del("a"), del("b"), del("c")]);
    expect(out).toEqual({ done: [a, b, c].map(trashed), skipped: 0, skippedDetail: [], stopped: null });
  });

  it("classifyBatchError: 403 and 404 not_found are skipped; everything else stops", () => {
    expect(classifyBatchError(new ApiFail(403, "forbidden", "x"))).toBe("skip");
    expect(classifyBatchError(new ApiFail(404, "not_found", "x"))).toBe("skip");
    expect(classifyBatchError(new ApiFail(404, "role_not_found", "x"))).toBe("stop");
    expect(classifyBatchError(new ApiFail(404, "group_not_found", "x"))).toBe("stop");
    expect(classifyBatchError(new ApiFail(409, "storage_quota_exceeded", "x"))).toBe("stop");
    expect(classifyBatchError(new ApiFail(409, "server_busy", "x"))).toBe("stop");
    expect(classifyBatchError(new ApiFail(429, "too_many_requests", "x"))).toBe("stop");
    expect(classifyBatchError(new ApiFail(500, "internal", "x"))).toBe("stop");
    expect(classifyBatchError(new TypeError("Failed to fetch"))).toBe("stop");
  });

  it("skip and continue: 403 and 404 not_found count into skipped, the rest are sent as usual", async () => {
    const calls = stubFetch({
      [del("a")]: () => ok(),
      [del("b")]: () => fail(403, "forbidden"),
      [del("c")]: () => fail(404, "not_found"),
      [del("d")]: () => ok(),
    });
    const [a, b, c, d] = notes("a", "b", "c", "d");
    const out = await deleteTargetsInOrder([a, b, c, d].map(noteT), { queryClient: newClient() });
    expect(calls).toHaveLength(4);
    expect(out.done).toEqual([trashed(a), trashed(d)]);
    expect(out.skipped).toBe(2);
    expect(out.stopped).toBeNull();
  });

  it("stop: nothing is sent after a 429; remaining is the selection-key form from the stopped item (inclusive) on", async () => {
    const calls = stubFetch({
      [del("a")]: () => ok(),
      [del("b")]: () => fail(429, "too_many_requests"),
      [del("c")]: () => ok(),
      [del("d")]: () => ok(),
    });
    const [a, b, c, d] = notes("a", "b", "c", "d");
    const out = await deleteTargetsInOrder([a, b, c, d].map(noteT), { queryClient: newClient() });
    expect(calls.map((x) => x.url)).toEqual(["/api/notes/a", "/api/notes/b"]);
    expect(out.done).toEqual([trashed(a)]);
    expect(out.skipped).toBe(0);
    expect(out.stopped?.remaining).toEqual([
      { kind: "note", id: "b" },
      { kind: "note", id: "c" },
      { kind: "note", id: "d" },
    ]);
    expect(out.stopped?.cause).toBeInstanceOf(ApiFail);
    expect((out.stopped?.cause as ApiFail).status).toBe(429);
  });

  it("hook timing: beforeEach runs before sending; afterFailure receives the classification", async () => {
    const calls = stubFetch({
      [del("a")]: () => ok(),
      [del("b")]: () => fail(403, "forbidden"),
      [del("c")]: () => fail(429, "too_many_requests"),
    });
    const sentBefore: Array<[string, number]> = [];
    const failures: Array<[string, number, string]> = [];
    await deleteTargetsInOrder(notes("a", "b", "c").map(noteT), {
      queryClient: newClient(),
      beforeEach: (target) => sentBefore.push([idOf(target), calls.length]),
      afterFailure: (target, err, kind) => failures.push([idOf(target), (err as ApiFail).status, kind]),
    });
    expect(sentBefore).toEqual([["a", 0], ["b", 1], ["c", 2]]);
    expect(failures).toEqual([["b", 403, "skip"], ["c", 429, "stop"]]);
  });

  it("empty array: none of the three actions sends a request", async () => {
    const calls = stubFetch({});
    const qc = newClient();
    const empty = { done: [], skipped: 0, skippedDetail: [], stopped: null };
    expect(await deleteTargetsInOrder([], { queryClient: qc })).toEqual(empty);
    expect(await moveNotesInOrder([], { groupId: "g1", keepHistory: false }, { queryClient: qc })).toEqual({ ...empty, referenceCopies: [] });
    expect(await copyNotesInOrder([], PERSONAL_ROOT, { queryClient: qc })).toEqual({ ...empty, referenceCopies: [] });
    expect(await runSequential([], () => ({ kind: "note", id: "x" }), () => Promise.resolve(1))).toEqual(empty);
    expect(calls).toHaveLength(0);
  });

  it("progress: reported after each success or skip; the stopped item is not reported", async () => {
    stubFetch({ [del("a")]: () => ok(), [del("b")]: () => fail(403, "forbidden"), [del("c")]: () => ok() });
    const progress: Array<[number, number]> = [];
    await deleteTargetsInOrder(notes("a", "b", "c").map(noteT), { queryClient: newClient(), onProgress: (p, t) => progress.push([p, t]) });
    expect(progress).toEqual([[1, 3], [2, 3], [3, 3]]);

    vi.unstubAllGlobals();
    stubFetch({ [del("a")]: () => ok(), [del("b")]: () => fail(429, "too_many_requests"), [del("c")]: () => ok() });
    const stopped: Array<[number, number]> = [];
    await deleteTargetsInOrder(notes("a", "b", "c").map(noteT), { queryClient: newClient(), onProgress: (p, t) => stopped.push([p, t]) });
    expect(stopped).toEqual([[1, 3]]);
  });
});

describe("moveNotesInOrder", () => {
  it("body, cache writes on success, reconcile order on failure; groups are still invalidated when stopped", async () => {
    const [a, b, c] = notes("a", "b", "c");
    const movedA = { ...a, groupId: "g1", group: { id: "g1", name: "R&D" } };
    const movedB = { ...b, groupId: "g1", group: { id: "g1", name: "R&D" } };
    const calls = stubFetch({
      [move("a")]: () => ok(movedA),
      [move("b")]: () => ok(movedB),
      [move("c")]: () => fail(403, "forbidden"),
    });
    const qc = newClient();
    qc.setQueryData<PublicLinkDto>(["public-link", "a"], { token: "tok", slug: "pub", width: "standard" } as PublicLinkDto);
    const keys = spyInvalidations(qc);
    const out = await moveNotesInOrder([a, b, c], { groupId: "g1", keepHistory: false }, { queryClient: qc });
    expect(calls.map((x) => x.body)).toEqual([{ groupId: "g1", keepHistory: false }, { groupId: "g1", keepHistory: false }, { groupId: "g1", keepHistory: false }]);
    expect(out.done).toEqual([movedA, movedB]);
    expect(out.skipped).toBe(1);
    expect(qc.getQueryData(["shares", "a"])).toEqual([]);
    expect(qc.getQueryData<PublicLinkDto>(["public-link", "a"])).toMatchObject({ token: null, slug: null });
    expect(qc.getQueryData(["note", "a"])).toEqual(movedA);
    expect(qc.getQueryData(["note", "b"])).toEqual(movedB);
    await waitFor(() => expect(keys).toContain(k("note", "c")));
    const noteC = keys.indexOf(k("note", "c"));
    expect(keys.indexOf(k("shares", "c"))).toBeGreaterThanOrEqual(0);
    expect(keys.indexOf(k("public-link", "c"))).toBeGreaterThanOrEqual(0);
    expect(keys.indexOf(k("shares", "c"))).toBeLessThan(noteC);
    expect(keys.indexOf(k("public-link", "c"))).toBeLessThan(noteC);

    vi.unstubAllGlobals();
    stubFetch({ [move("a")]: () => fail(429, "too_many_requests") });
    const qc2 = newClient();
    const keys2 = spyInvalidations(qc2);
    const out2 = await moveNotesInOrder([a, b], { groupId: "g1", keepHistory: false }, { queryClient: qc2 });
    expect(out2.stopped?.remaining).toEqual([{ kind: "note", id: "a" }, { kind: "note", id: "b" }]);
    expect(keys2).toContain(k("groups"));
    await waitFor(() => expect(keys2).toContain(k("note", "a")));
    // Stop case: the first note gets 429; groups are invalidated once in finally and once in the reconcile order.
    expect(keys2.filter((x) => x === k("groups"))).toHaveLength(2);
  });
});

describe("copyNotesInOrder", () => {
  it("body depends on the destination, copies are written into the cache, notes are invalidated after the whole batch; also when stopped", async () => {
    const [a, b] = notes("a", "b");
    const copyA = personalNote({ id: "ca", title: "T-a" });
    const copyB = personalNote({ id: "cb", title: "T-b", groupId: "g1", group: { id: "g1", name: "R&D" } });
    const calls = stubFetch({ [copy("a")]: () => ok(copyA), [copy("b")]: () => ok(copyB) });
    const qc = newClient();
    const keys = spyInvalidations(qc);
    const out = await copyNotesInOrder([a], PERSONAL_ROOT, { queryClient: qc });
    expect(calls[0].body).toEqual({});
    expect(out.done).toEqual([copyA]);
    expect(qc.getQueryData(["note", "ca"])).toEqual(copyA);
    expect(keys).toContain(k("notes"));

    const out2 = await copyNotesInOrder([b], RND_ROOT, { queryClient: qc });
    expect(calls[1].body).toEqual({ groupId: "g1" });
    expect(out2.done).toEqual([copyB]);
    expect(qc.getQueryData(["note", "cb"])).toEqual(copyB);

    vi.unstubAllGlobals();
    stubFetch({ [copy("a")]: () => ok(copyA), [copy("b")]: () => fail(429, "too_many_requests") });
    const qc2 = newClient();
    const keys2 = spyInvalidations(qc2);
    const out3 = await copyNotesInOrder([a, b], PERSONAL_ROOT, { queryClient: qc2 });
    expect(out3.stopped).not.toBeNull();
    expect(keys2).toContain(k("notes"));
  });
});

describe("copyReferences", () => {
  const pair = (from: string, to: string): CopiedFileRef => ({ fromItemId: from, toItemId: to });
  const copied = (...files: CopiedFileRef[]): ReferenceCopiesDto => ({ files, linkItemIds: [], left: 0 });
  const body = { groupId: "g1", keepHistory: false };

  it("move: each request carries the pairs of the earlier replies; replies are collected and not cached with the note", async () => {
    const [a, b, c] = notes("a", "b", "c");
    const first = copied(pair("f1", "t1"));
    const second = copied(pair("f1", "t1"), pair("f2", "t2"));
    const calls = stubFetch({
      [move("a")]: () => ok({ ...a, groupId: "g1", referenceCopies: first }),
      [move("b")]: () => ok({ ...b, groupId: "g1", referenceCopies: second }),
      [move("c")]: () => ok({ ...c, groupId: "g1", referenceCopies: copied() }),
    });
    const qc = newClient();
    const keys = spyInvalidations(qc);
    const out = await moveNotesInOrder([a, b, c], body, { queryClient: qc, copyReferences: true });
    expect(calls.map((x) => x.body)).toEqual([
      { ...body, copyReferences: true },
      { ...body, copyReferences: true, reuseCopies: [pair("f1", "t1")] },
      { ...body, copyReferences: true, reuseCopies: [pair("f1", "t1"), pair("f2", "t2")] },
    ]);
    expect(out.referenceCopies).toEqual([first, second, copied()]);
    expect(out.done).toEqual([a, b, c].map((note) => ({ ...note, groupId: "g1" })));
    expect(qc.getQueryData(["note", "a"])).toEqual({ ...a, groupId: "g1" });
    expect(keys).toEqual(expect.arrayContaining([k("space-items"), k("groups", "g1", "storage")]));
  });

  it("copy: the same, also past a skipped note; the target library's usage is refetched", async () => {
    const [a, b, c] = notes("a", "b", "c");
    const copyOf = (id: string) => personalNote({ id: `c${id}`, title: id });
    const calls = stubFetch({
      [copy("a")]: () => ok({ ...copyOf("a"), referenceCopies: copied(pair("f1", "t1")) }),
      [copy("b")]: () => fail(403, "forbidden"),
      [copy("c")]: () => ok({ ...copyOf("c"), referenceCopies: copied(pair("f1", "t1")) }),
    });
    const qc = newClient();
    const keys = spyInvalidations(qc);
    const out = await copyNotesInOrder([a, b, c], PERSONAL_ROOT, { queryClient: qc, copyReferences: true });
    expect(calls.map((x) => x.body)).toEqual([
      { copyReferences: true },
      { copyReferences: true, reuseCopies: [pair("f1", "t1")] },
      { copyReferences: true, reuseCopies: [pair("f1", "t1")] },
    ]);
    expect(out.skipped).toBe(1);
    expect(qc.getQueryData(["note", "ca"])).toEqual(copyOf("a"));
    expect(keys).toEqual(expect.arrayContaining([k("space-items"), k("storage")]));
  });

  it("off: neither field is sent, even if a reply lists copies", async () => {
    const [a, b] = notes("a", "b");
    const calls = stubFetch({
      [move("a")]: () => ok({ ...a, referenceCopies: copied(pair("f1", "t1")) }),
      [move("b")]: () => ok(b),
    });
    await moveNotesInOrder([a, b], body, { queryClient: newClient(), copyReferences: false });
    expect(calls.map((x) => x.body)).toEqual([body, body]);
  });

  it("make a copy never sends the field", async () => {
    const [a] = notes("a");
    const calls = stubFetch({ [copy("a")]: () => ok(personalNote({ id: "ca", title: "a" })) });
    await copyNotesInOrder([a], { kind: "makeCopy" }, { queryClient: newClient(), copyReferences: true });
    expect(calls[0]!.body).toEqual({});
  });

  it("stopped by a 429: what was copied so far is kept in the outcome", async () => {
    const [a, b] = notes("a", "b");
    stubFetch({
      [move("a")]: () => ok({ ...a, referenceCopies: copied(pair("f1", "t1")) }),
      [move("b")]: () => fail(429, "too_many_requests"),
    });
    const out = await moveNotesInOrder([a, b], body, { queryClient: newClient(), copyReferences: true });
    expect(out.stopped?.remaining).toEqual([{ kind: "note", id: "b" }]);
    expect(out.referenceCopies).toEqual([copied(pair("f1", "t1"))]);
  });

  it("only the newest pairs are sent, and a pair used again counts as new", async () => {
    const [a, b, c] = notes("a", "b", "c");
    const many = Array.from({ length: MAX_REUSE_COPIES }, (_, i) => pair(`f${i}`, `t${i}`));
    const calls = stubFetch({
      [move("a")]: () => ok({ ...a, referenceCopies: copied(...many) }),
      [move("b")]: () => ok({ ...b, referenceCopies: copied(pair("f0", "t0"), pair("new", "tn")) }),
      [move("c")]: () => ok(c),
    });
    await moveNotesInOrder([a, b, c], body, { queryClient: newClient(), copyReferences: true });
    const sent = (calls[2]!.body as { reuseCopies: CopiedFileRef[] }).reuseCopies;
    expect(sent).toHaveLength(MAX_REUSE_COPIES);
    expect(sent.slice(-2)).toEqual([pair("f0", "t0"), pair("new", "tn")]);
    expect(sent[0]).toEqual(pair("f2", "t2"));
  });
});

describe("hook throws (what finally is for)", () => {
  it("onProgress throws -> the whole batch rejects, and the batch-level invalidation of all three actions still happens", async () => {
    const boom = (): never => {
      throw new Error("boom");
    };
    const [a] = notes("a");
    stubFetch({
      [del("a")]: () => ok(),
      [move("a")]: () => ok({ ...a, groupId: "g1" }),
      [copy("a")]: () => ok(personalNote({ id: "ca", title: "T-a" })),
    });

    const qc1 = newClient();
    const keys1 = spyInvalidations(qc1);
    await expect(deleteTargetsInOrder([noteT(a)], { queryClient: qc1, onProgress: boom })).rejects.toThrow("boom");
    expect(sorted(keys1)).toEqual(sorted(SB6_STOP_KEYS));

    const qc2 = newClient();
    const keys2 = spyInvalidations(qc2);
    await expect(moveNotesInOrder([a], { groupId: "g1", keepHistory: false }, { queryClient: qc2, onProgress: boom })).rejects.toThrow("boom");
    expect(keys2).toContain(k("groups"));

    const qc3 = newClient();
    const keys3 = spyInvalidations(qc3);
    await expect(copyNotesInOrder([a], PERSONAL_ROOT, { queryClient: qc3, onProgress: boom })).rejects.toThrow("boom");
    expect(keys3).toContain(k("notes"));
  });
});

const folderT = (id: string, parentId: string | null = null): SelectionTarget => ({ kind: "folder", folder: folderDto({ id, name: id, parentId }) });
const patchFolder = (id: string): string => `PATCH /api/folders/${id}`;
const putFolder = (id: string): string => `PUT /api/notes/${id}/folder`;
const delFolder = (id: string): string => `DELETE /api/folders/${id}`;
const lines = (calls: readonly Call[]): string[] => calls.map((x) => `${x.method} ${x.url} ${JSON.stringify(x.body ?? null)}`);

describe("classifyBatchError (folder error codes)", () => {
  it("folder_not_found stops by default and skips with { folderGone: skip }; folder_delete_blocked (403) skips; folder_name_taken (409) stops", () => {
    const gone = new ApiFail(404, "folder_not_found", "x");
    expect(classifyBatchError(gone)).toBe("stop");
    expect(classifyBatchError(gone, { folderGone: "stop" })).toBe("stop");
    expect(classifyBatchError(gone, { folderGone: "skip" })).toBe("skip");
    expect(classifyBatchError(new ApiFail(403, "folder_delete_blocked", "x"))).toBe("skip");
    expect(classifyBatchError(new ApiFail(409, "folder_name_taken", "x"))).toBe("stop");
    expect(classifyBatchError(new ApiFail(404, "not_found", "x"), { folderGone: "skip" })).toBe("skip");
    expect(classifyBatchError(new ApiFail(429, "too_many_requests", "x"), { folderGone: "skip" })).toBe("stop");
  });
});

describe("placeTargetsInOrder (same space)", () => {
  const p1 = personalNote({ id: "p1", title: "P1", folderId: "B" });

  it("PATCH folders then PUT notes in order; done carries the original place; the root sends null; successful notes are written into the cache", async () => {
    const placedP1 = { ...p1, folderId: "C" };
    const calls = stubFetch({
      [patchFolder("A")]: () => ok(folderDto({ id: "A", name: "A", parentId: "C" })),
      [putFolder("p1")]: () => ok(placedP1),
    });
    const qc = newClient();
    const out = await placeTargetsInOrder([folderT("A"), noteT(p1)], "C", { queryClient: qc });
    expect(lines(calls)).toEqual(['PATCH /api/folders/A {"parentId":"C"}', 'PUT /api/notes/p1/folder {"folderId":"C"}']);
    expect(out).toEqual({
      done: [
        { kind: "folder", id: "A", from: null },
        { kind: "note", id: "p1", from: "B" },
      ],
      skipped: 0,
      skippedDetail: [],
      stopped: null,
    });
    expect(qc.getQueryData(["note", "p1"])).toEqual(placedP1);

    vi.unstubAllGlobals();
    const rootCalls = stubFetch({
      [patchFolder("A")]: () => ok(folderDto({ id: "A", name: "A" })),
      [putFolder("p1")]: () => ok({ ...p1, folderId: null }),
    });
    await placeTargetsInOrder([folderT("A", "X"), noteT(p1)], null, { queryClient: newClient() });
    expect(lines(rootCalls)).toEqual(['PATCH /api/folders/A {"parentId":null}', 'PUT /api/notes/p1/folder {"folderId":null}']);
  });

  it("second item 404 folder_not_found -> stop (not skip); remaining holds only it; finally invalidates folders, notes, trash", async () => {
    const calls = stubFetch({
      [patchFolder("A")]: () => ok(folderDto({ id: "A", name: "A", parentId: "C" })),
      [putFolder("p1")]: () => fail(404, "folder_not_found"),
    });
    const qc = newClient();
    const keys = spyInvalidations(qc);
    const out = await placeTargetsInOrder([folderT("A"), noteT(p1)], "C", { queryClient: qc });
    expect(calls).toHaveLength(2);
    expect(out.done).toEqual([{ kind: "folder", id: "A", from: null }]);
    expect(out.skipped).toBe(0);
    expect(out.stopped?.remaining).toEqual([{ kind: "note", id: "p1" }]);
    expect((out.stopped?.cause as ApiFail).code).toBe("folder_not_found");
    expect(keys).toEqual(expect.arrayContaining([k("folders"), k("notes"), k("trash")]));
  });

  it("429 -> stop, nothing sent afterwards", async () => {
    const calls = stubFetch({
      [putFolder("p1")]: () => fail(429, "too_many_requests"),
      [patchFolder("A")]: () => ok(folderDto({ id: "A", name: "A" })),
    });
    const out = await placeTargetsInOrder([noteT(p1), folderT("A")], "C", { queryClient: newClient() });
    expect(calls).toHaveLength(1);
    expect(out.done).toEqual([]);
    expect(out.stopped?.remaining).toEqual([
      { kind: "note", id: "p1" },
      { kind: "folder", id: "A" },
    ]);
  });
});

describe("undoPlacements", () => {
  const placed: PlacedItem[] = [
    { kind: "folder", id: "A", from: null },
    { kind: "note", id: "p1", from: "B" },
    { kind: "note", id: "p2", from: null },
  ];

  it("sends each back to its own from, in order; done = the items sent back successfully", async () => {
    const calls = stubFetch({
      [patchFolder("A")]: () => ok(folderDto({ id: "A", name: "A" })),
      [putFolder("p1")]: () => ok(personalNote({ id: "p1", title: "P1", folderId: "B" })),
      [putFolder("p2")]: () => ok(personalNote({ id: "p2", title: "P2" })),
    });
    const out = await undoPlacements(placed, { queryClient: newClient() });
    expect(lines(calls)).toEqual([
      'PATCH /api/folders/A {"parentId":null}',
      'PUT /api/notes/p1/folder {"folderId":"B"}',
      'PUT /api/notes/p2/folder {"folderId":null}',
    ]);
    expect(out).toEqual({ done: placed, skipped: 0, skippedDetail: [], stopped: null });
  });

  it("second item 429 -> stop, done length 1, the third is not sent", async () => {
    const calls = stubFetch({
      [patchFolder("A")]: () => ok(folderDto({ id: "A", name: "A" })),
      [putFolder("p1")]: () => fail(429, "too_many_requests"),
      [putFolder("p2")]: () => ok(personalNote({ id: "p2", title: "P2" })),
    });
    const out = await undoPlacements(placed, { queryClient: newClient() });
    expect(calls).toHaveLength(2);
    expect(out.done).toHaveLength(1);
    expect(out.stopped?.remaining).toEqual([
      { kind: "note", id: "p1" },
      { kind: "note", id: "p2" },
    ]);
  });
});

describe("deleteTargetsInOrder", () => {
  it("after the whole batch invalidates exactly folders / notes / trash / backlinks and every successful note; also when stopped", async () => {
    stubFetch({ [del("a")]: () => ok(), [del("b")]: () => ok() });
    const qc = newClient();
    const keys = spyInvalidations(qc);
    await deleteTargetsInOrder(notes("a", "b").map(noteT), { queryClient: qc });
    expect(sorted(keys)).toEqual(sorted([k("folders"), k("notes"), k("trash"), k("backlinks"), k("note", "a"), k("note", "b")]));

    vi.unstubAllGlobals();
    stubFetch({ [del("a")]: () => ok(), [del("b")]: () => fail(429, "too_many_requests") });
    const qc2 = newClient();
    const keys2 = spyInvalidations(qc2);
    const out = await deleteTargetsInOrder(notes("a", "b").map(noteT), { queryClient: qc2 });
    expect(out.stopped).not.toBeNull();
    expect(sorted(keys2)).toEqual(sorted(SB6_STOP_KEYS));
  });

  it("folders first, notes after; folder 403 folder_delete_blocked and 404 folder_not_found are both skipped; collects trashedNoteIds", async () => {
    const [n1, n2] = notes("n1", "n2");
    const calls = stubFetch({
      [delFolder("F1")]: () => ok({ trashedNoteIds: ["x1", "x2"], deletedFolderIds: ["F1"] }),
      [delFolder("F2")]: () => fail(403, "folder_delete_blocked"),
      [delFolder("F3")]: () => fail(404, "folder_not_found"),
      [del("n1")]: () => ok(),
      [del("n2")]: () => ok(),
    });
    const qc = newClient();
    const keys = spyInvalidations(qc);
    const f1 = folderT("F1");
    const out = await deleteTargetsInOrder([noteT(n1), f1, folderT("F2"), folderT("F3"), noteT(n2)], { queryClient: qc });
    expect(calls.map((x) => `${x.method} ${x.url}`)).toEqual([delFolder("F1"), delFolder("F2"), delFolder("F3"), del("n1"), del("n2")]);
    expect(out.done).toEqual([
      { target: f1, trashedNoteIds: ["x1", "x2"] },
      { target: noteT(n1), trashedNoteIds: ["n1"] },
      { target: noteT(n2), trashedNoteIds: ["n2"] },
    ]);
    expect(out.stopped).toBeNull();
    expect(out.skipped).toBe(2);
    expect(out.skippedDetail.map((s) => [s.node, (s.err as ApiFail).status, (s.err as ApiFail).code])).toEqual([
      [{ kind: "folder", id: "F2" }, 403, "folder_delete_blocked"],
      [{ kind: "folder", id: "F3" }, 404, "folder_not_found"],
    ]);
    expect(keys).toEqual(
      expect.arrayContaining([k("folders"), k("notes"), k("trash"), k("backlinks"), k("note", "x1"), k("note", "x2"), k("note", "n1"), k("note", "n2")]),
    );
  });

  it("a note's 404 folder_not_found does not get the folder skip (it stops); the hook receives SelectionTarget", async () => {
    const [n1] = notes("n1");
    stubFetch({ [del("n1")]: () => fail(404, "folder_not_found") });
    const seen: Array<[string, string]> = [];
    const out = await deleteTargetsInOrder([noteT(n1)], {
      queryClient: newClient(),
      beforeEach: (target) => seen.push(["before", target.kind]),
      afterFailure: (target, _err, kind) => seen.push([target.kind, kind]),
    });
    expect(out.stopped?.remaining).toEqual([{ kind: "note", id: "n1" }]);
    expect(seen).toEqual([
      ["before", "note"],
      ["note", "stop"],
    ]);
  });
});

describe("moveNotesInOrder (signature)", () => {
  it("body: with a folder {groupId, folderId}, root only {groupId}; finally also invalidates folders", async () => {
    const [a] = notes("a");
    const calls = stubFetch({ [move("a")]: () => ok({ ...a, groupId: "G" }) });
    const qc = newClient();
    const keys = spyInvalidations(qc);
    await moveNotesInOrder([a], { groupId: "G", folderId: "GF", keepHistory: false }, { queryClient: qc });
    await moveNotesInOrder([a], { groupId: "G", keepHistory: false }, { queryClient: qc });
    // A key present with value undefined (a common way callers write it) must not send a folderId key either.
    await moveNotesInOrder([a], { groupId: "G", folderId: undefined, keepHistory: false }, { queryClient: qc });
    expect(calls.map((x) => JSON.stringify(x.body))).toEqual(['{"groupId":"G","folderId":"GF","keepHistory":false}', '{"groupId":"G","keepHistory":false}', '{"groupId":"G","keepHistory":false}']);
    expect(keys).toContain(k("folders"));
  });
});

describe("copyNotesInOrder (destination)", () => {
  const G = groupDto({ id: "G", name: "G" }, memberRole());

  it("creates copies: each lands back in its own group and folder; if the original folder 404s -> that note is resent without folderId and counts as done", async () => {
    const p1 = personalNote({ id: "p1", title: "P1", folderId: "A" });
    const g1 = groupNote({ id: "g1", title: "G1", group: G, folderId: "GF" });
    const root = personalNote({ id: "r", title: "R" });
    let p1Tries = 0;
    const calls = stubFetch({
      [copy("p1")]: () => {
        p1Tries += 1;
        return p1Tries === 1 ? fail(404, "folder_not_found") : ok(personalNote({ id: "c-p1", title: "P1" }));
      },
      [copy("g1")]: () => ok(personalNote({ id: "c-g1", title: "G1" })),
      [copy("r")]: () => ok(personalNote({ id: "c-r", title: "R" })),
    });
    const qc = newClient();
    const keys = spyInvalidations(qc);
    const out = await copyNotesInOrder([p1, g1, root], { kind: "makeCopy" }, { queryClient: qc });
    expect(lines(calls)).toEqual([
      'POST /api/notes/p1/copy {"folderId":"A"}',
      "POST /api/notes/p1/copy {}",
      'POST /api/notes/g1/copy {"groupId":"G","folderId":"GF"}',
      "POST /api/notes/r/copy {}",
    ]);
    expect(out.done.map((n) => n.id)).toEqual(["c-p1", "c-g1", "c-r"]);
    expect(out.skipped).toBe(0);
    expect(out.stopped).toBeNull();
    expect(qc.getQueryData(["note", "c-p1"])).toMatchObject({ id: "c-p1" });
    expect(keys).toEqual(expect.arrayContaining([k("notes"), k("folders")]));
  });

  it("a group note whose original folder 404s -> keeps groupId when resent", async () => {
    const g1 = groupNote({ id: "g1", title: "G1", group: G, folderId: "GF" });
    let tries = 0;
    const calls = stubFetch({
      [copy("g1")]: () => {
        tries += 1;
        return tries === 1 ? fail(404, "folder_not_found") : ok(personalNote({ id: "c-g1", title: "G1" }));
      },
    });
    const out = await copyNotesInOrder([g1], { kind: "makeCopy" }, { queryClient: newClient() });
    expect(lines(calls)).toEqual(['POST /api/notes/g1/copy {"groupId":"G","folderId":"GF"}', 'POST /api/notes/g1/copy {"groupId":"G"}']);
    expect(out.done).toHaveLength(1);
  });

  it("an explicitly chosen folder 404 -> stop, no resend", async () => {
    const [a, b] = notes("a", "b");
    const calls = stubFetch({ [copy("a")]: () => fail(404, "folder_not_found"), [copy("b")]: () => ok(personalNote({ id: "cb", title: "B" })) });
    const target: DestTarget = {
      kind: "place",
      space: { kind: "group", groupId: "G", name: "G" },
      folder: folderDto({ id: "GF", name: "GF", space: { kind: "group", groupId: "G" } }),
    };
    const out = await copyNotesInOrder([a, b], target, { queryClient: newClient() });
    expect(lines(calls)).toEqual(['POST /api/notes/a/copy {"groupId":"G","folderId":"GF"}']);
    expect(out.done).toEqual([]);
    expect(out.stopped?.remaining).toEqual([
      { kind: "note", id: "a" },
      { kind: "note", id: "b" },
    ]);
  });

  it("personal folder destination -> {folderId} (no groupId)", async () => {
    const [a] = notes("a");
    const calls = stubFetch({ [copy("a")]: () => ok(personalNote({ id: "ca", title: "A" })) });
    await copyNotesInOrder([a], { kind: "place", space: { kind: "personal" }, folder: folderDto({ id: "PF", name: "PF" }) }, { queryClient: newClient() });
    expect(lines(calls)).toEqual(['POST /api/notes/a/copy {"folderId":"PF"}']);
  });
});

describe("unfavoriteInOrder", () => {
  const favs = (...ids: string[]): FavoriteDto[] => ids.map((noteId) => ({ noteId, favoritedAt: "2026-03-01T00:00:00.000Z" }));
  const ids = (qc: QueryClient): string[] | undefined => qc.getQueryData<FavoriteDto[]>(["favorites"])?.map((favorite) => favorite.noteId);

  it("DELETE in order; each success is filtered out of [favorites]; [favorites] is invalidated once per batch", async () => {
    const calls = stubFetch({
      "DELETE /api/favorites/a": () => ok(),
      "DELETE /api/favorites/b": () => ok(),
      "DELETE /api/favorites/c": () => ok(),
    });
    const qc = newClient();
    qc.setQueryData(["favorites"], favs("a", "b", "c", "d"));
    const invalidations = spyInvalidations(qc);
    const seen: Array<string[] | undefined> = [];
    const outcome = await unfavoriteInOrder(["a", "b", "c"], { queryClient: qc, onProgress: () => seen.push(ids(qc)) });
    expect(calls.map((call) => `${call.method} ${call.url}`)).toEqual(["DELETE /api/favorites/a", "DELETE /api/favorites/b", "DELETE /api/favorites/c"]);
    expect(seen).toEqual([["b", "c", "d"], ["c", "d"], ["d"]]);
    expect(outcome.done).toEqual(["a", "b", "c"]);
    expect(outcome.stopped).toBeNull();
    expect(invalidations).toEqual([k("favorites")]);
  });

  it("429 -> stop, nothing sent afterwards, completed ones already filtered out, remaining starts from the stopped item; also invalidates when stopped", async () => {
    const calls = stubFetch({
      "DELETE /api/favorites/a": () => ok(),
      "DELETE /api/favorites/b": () => fail(429, "too_many_requests"),
    });
    const qc = newClient();
    qc.setQueryData(["favorites"], favs("a", "b", "c"));
    const invalidations = spyInvalidations(qc);
    const outcome = await unfavoriteInOrder(["a", "b", "c"], { queryClient: qc });
    expect(calls).toHaveLength(2);
    expect(outcome.done).toEqual(["a"]);
    expect(outcome.stopped?.remaining).toEqual([{ kind: "note", id: "b" }, { kind: "note", id: "c" }]);
    expect(ids(qc)).toEqual(["b", "c"]);
    expect(invalidations).toEqual([k("favorites")]);
  });

  it("404 not_found -> skip and continue with the next; not created when the cache is not loaded", async () => {
    stubFetch({
      "DELETE /api/favorites/a": () => fail(404, "not_found"),
      "DELETE /api/favorites/b": () => ok(),
    });
    const qc = newClient();
    const outcome = await unfavoriteInOrder(["a", "b"], { queryClient: qc });
    expect(outcome.done).toEqual(["b"]);
    expect(outcome.skipped).toBe(1);
    expect(outcome.stopped).toBeNull();
    expect(qc.getQueryData(["favorites"])).toBeUndefined();
  });
});
