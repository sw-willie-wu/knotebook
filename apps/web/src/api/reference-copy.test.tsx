import { afterEach, describe, expect, it, vi } from "vitest";
import { act, renderHook, waitFor } from "@testing-library/react";
import { focusManager, onlineManager, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import type { ReactNode } from "react";
import type { ReferenceCopyPreviewDto } from "@knotebook/shared";
import { copyPreview, PREVIEW_URL } from "@/test/reference-copy-fixtures";
import { useReferenceCopy, type ReferenceCopyInput } from "./reference-copy";

const INPUT: ReferenceCopyInput = { noteIds: ["n1", "n2"], action: "move", groupId: "g1", enabled: true };

const response = (status: number, body: unknown): Response =>
  ({ ok: status < 400, status, json: () => Promise.resolve(body) }) as unknown as Response;
const ready = (over: Partial<ReferenceCopyPreviewDto> = {}) => () => Promise.resolve(response(200, copyPreview(over)));
const failure = (status: number, code: string) => () => Promise.resolve(response(status, { error: { code, message: "x" } }));

/** Answers in order; the last one repeats. */
function stubFetch(...answers: Array<() => Promise<Response>>) {
  const fetchMock = vi.fn<typeof fetch>(() => {
    const answer = answers.length > 1 ? answers.shift()! : answers[0]!;
    return answer();
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    count: () => fetchMock.mock.calls.length,
    sent: () => fetchMock.mock.calls.map(([url, init]) => ({ url: String(url), method: init?.method, body: JSON.parse(String(init?.body)) as unknown })),
  };
}

// The client keeps react-query's default retries, so the hook's own retry rule is what is measured.
function setup(over: Partial<ReferenceCopyInput> = {}, client = new QueryClient()) {
  const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
  return { client, ...renderHook((input: ReferenceCopyInput) => useReferenceCopy(input), { wrapper, initialProps: { ...INPUT, ...over } }) };
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("useReferenceCopy", () => {
  it("disabled: off, nothing is asked and nothing is held back", async () => {
    const f = stubFetch(ready({ files: 1 }));
    const { result } = setup({ enabled: false });
    await act(async () => {});
    expect(result.current).toMatchObject({ state: "off", preview: null, confirmDisabled: false, send: false });
    expect(f.count()).toBe(0);
  });

  it("asks once with the notes, the action and the group; confirm waits for the answer", async () => {
    const f = stubFetch(ready({ files: 1, fileBytes: 10 }));
    const { result } = setup();
    expect(result.current).toMatchObject({ state: "loading", preview: null, confirmDisabled: true, send: false });
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(result.current).toMatchObject({ checked: true, confirmDisabled: false, send: true, preview: copyPreview({ files: 1, fileBytes: 10 }) });
    expect(f.sent()).toEqual([{ url: PREVIEW_URL, method: "POST", body: { noteIds: ["n1", "n2"], action: "move", groupId: "g1" } }]);
  });

  it("a copy to one's own notes sends no groupId", async () => {
    const f = stubFetch(ready());
    const { result } = setup({ action: "copy", groupId: null });
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(f.sent()[0]!.body).toEqual({ noteIds: ["n1", "n2"], action: "copy" });
  });

  it("unticking sends nothing", async () => {
    stubFetch(ready({ links: 2 }));
    const { result } = setup();
    await waitFor(() => expect(result.current.send).toBe(true));
    act(() => result.current.setChecked(false));
    expect(result.current).toMatchObject({ checked: false, confirmDisabled: false, send: false });
  });

  it.each(["storage", "links"] as const)("blocked by %s: confirm is held back until the box is unticked", async (blocked) => {
    stubFetch(ready({ files: 1, links: 1, blocked }));
    const { result } = setup();
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(result.current).toMatchObject({ confirmDisabled: true, send: false });
    act(() => result.current.setChecked(false));
    expect(result.current).toMatchObject({ confirmDisabled: false, send: false });
    act(() => result.current.setChecked(true));
    expect(result.current.confirmDisabled).toBe(true);
  });

  it("nothing to copy: ready, but nothing is sent", async () => {
    stubFetch(ready({ unreadable: 2, notes: 1 }));
    const { result } = setup();
    await waitFor(() => expect(result.current.state).toBe("ready"));
    expect(result.current).toMatchObject({ confirmDisabled: false, send: false });
  });

  it.each([
    ["the API's own 404", failure(404, "not_found")],
    ["a 404 without an error body", () => Promise.resolve(response(404, "Not Found"))],
  ])("older server (%s): off, asked once", async (_name, answer) => {
    const f = stubFetch(answer);
    const { result } = setup();
    await waitFor(() => expect(result.current.state).toBe("off"));
    expect(result.current).toMatchObject({ confirmDisabled: false, send: false });
    expect(f.count()).toBe(1);
  });

  it.each([
    [404, "group_not_found"],
    [403, "forbidden"],
    [429, "too_many_requests"],
  ])("%i %s: failed without a second try; confirm stays possible and sends nothing", async (status, code) => {
    const f = stubFetch(failure(status, code));
    const { result } = setup();
    await waitFor(() => expect(result.current.state).toBe("failed"));
    expect(result.current).toMatchObject({ preview: null, confirmDisabled: false, send: false });
    expect(f.count()).toBe(1);
  });

  it("a network error is tried once more", async () => {
    const f = stubFetch(() => Promise.reject(new TypeError("Failed to fetch")));
    const { result } = setup();
    await waitFor(() => expect(result.current.state).toBe("failed"));
    expect(f.count()).toBe(2);
  });

  it("offline: fails instead of holding confirm back for ever", async () => {
    stubFetch(() => Promise.reject(new TypeError("Failed to fetch")));
    onlineManager.setOnline(false);
    try {
      const { result } = setup();
      await waitFor(() => expect(result.current.state).toBe("failed"), { timeout: 3000 });
      expect(result.current.confirmDisabled).toBe(false);
    } finally {
      onlineManager.setOnline(true);
    }
  });

  it("coming back to the page keeps the answer the person is looking at", async () => {
    const f = stubFetch(ready({ files: 1 }), ready({ files: 9 }));
    const { result } = setup();
    await waitFor(() => expect(result.current.state).toBe("ready"));
    try {
      await act(async () => {
        focusManager.setFocused(false);
        focusManager.setFocused(true);
        await new Promise((resolve) => setTimeout(resolve, 20));
      });
      expect(f.count()).toBe(1);
      expect(result.current.preview?.files).toBe(1);
    } finally {
      focusManager.setFocused(undefined);
    }
  });

  it("retry asks again and holds confirm back meanwhile", async () => {
    stubFetch(failure(429, "too_many_requests"), () => new Promise<Response>((resolve) => setTimeout(() => resolve(response(200, copyPreview({ files: 1 }))), 200)));
    const { result } = setup();
    await waitFor(() => expect(result.current.state).toBe("failed"));
    act(() => result.current.retry());
    await waitFor(() => expect(result.current).toMatchObject({ state: "loading", confirmDisabled: true }));
    await waitFor(() => expect(result.current).toMatchObject({ state: "ready", send: true }));
  });

  it("a later opening starts over instead of showing the earlier answer", async () => {
    const f = stubFetch(ready({ files: 1 }), () => new Promise<Response>(() => {}));
    const first = setup();
    await waitFor(() => expect(first.result.current.state).toBe("ready"));
    const second = setup({}, first.client);
    expect(second.result.current).toMatchObject({ state: "loading", preview: null });
    await waitFor(() => expect(f.count()).toBe(2));
  });
});
