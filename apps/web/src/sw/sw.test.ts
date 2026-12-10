import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PUSH_SW_OPEN_MESSAGE } from "@knotebook/shared";

type Handler = (event: unknown) => void;

const origin = "https://kn.example";
const actor = { userId: "u1", handle: "bob", displayName: "Bob", avatar: null, agentLabel: null };
const mention = { id: "n1", kind: "mention", agentLabel: null, actor, createdAt: "2026-01-01T00:00:00Z", canOpen: true, noteId: "note1", noteTitle: "Plan", commentId: "c1", excerpt: "hi", isNew: true };

interface FakeClient {
  url: string;
  focused: boolean;
  visibilityState: string;
  focus: ReturnType<typeof vi.fn>;
  postMessage: ReturnType<typeof vi.fn>;
  navigate: ReturnType<typeof vi.fn>;
}

function client(url: string, focused = true): FakeClient {
  return { url, focused, visibilityState: "visible", focus: vi.fn(async () => undefined), postMessage: vi.fn(), navigate: vi.fn() };
}

let handlers: Record<string, Handler>;
let showNotification: ReturnType<typeof vi.fn>;
let matchAll: ReturnType<typeof vi.fn>;
let openWindow: ReturnType<typeof vi.fn>;

beforeEach(async () => {
  handlers = {};
  showNotification = vi.fn(async () => undefined);
  matchAll = vi.fn(async () => []);
  openWindow = vi.fn(async () => null);
  vi.stubGlobal("self", {
    clients: { claim: vi.fn(async () => undefined), matchAll, openWindow },
    registration: { showNotification },
    location: { origin },
    skipWaiting: vi.fn(async () => undefined),
    addEventListener: (type: string, handler: Handler) => {
      handlers[type] = handler;
    },
  });
  vi.resetModules();
  await import("./sw");
});

afterEach(() => {
  vi.unstubAllGlobals();
});

async function push(text: string | null): Promise<void> {
  const waits: Promise<unknown>[] = [];
  handlers.push!({ data: text === null ? null : { text: () => text }, waitUntil: (p: Promise<unknown>) => waits.push(p) });
  expect(waits).toHaveLength(1);
  await Promise.all(waits);
}

async function click(data: unknown): Promise<{ closed: boolean }> {
  const waits: Promise<unknown>[] = [];
  const notification = { close: vi.fn(), data };
  handlers.notificationclick!({ notification, waitUntil: (p: Promise<unknown>) => waits.push(p) });
  await Promise.all(waits);
  return { closed: notification.close.mock.calls.length === 1 };
}

describe("push", () => {
  it("shows a single notification tagged with its id and pointing at its target", async () => {
    await push(JSON.stringify({ v: 1, locale: "en", notification: mention }));
    expect(showNotification).toHaveBeenCalledTimes(1);
    const [title, options] = showNotification.mock.calls[0] as [string, { body: string; tag: string; data: unknown }];
    expect(title).toContain("Bob");
    expect(options.tag).toBe("n1");
    expect(options.body).toBe("Plan\nhi");
    expect(options.data).toEqual({ url: "/notes/note1?comment=c1" });
  });

  it("shows a summary with a fresh tag per batch that opens the root", async () => {
    vi.spyOn(Date, "now").mockReturnValueOnce(111).mockReturnValueOnce(222);
    await push(JSON.stringify({ v: 1, locale: "zh-TW", count: 3 }));
    await push(JSON.stringify({ v: 1, locale: "zh-TW", count: 3 }));
    const calls = showNotification.mock.calls as [string, { tag: string; data: unknown }][];
    expect(calls[0]![0]).toBe("3 則新通知");
    expect(calls[0]![1].data).toEqual({ url: "/" });
    expect(calls[0]![1].tag).not.toBe(calls[1]![1].tag);
  });

  it.each([
    ["invalid JSON", "not json"],
    ["an empty body", ""],
    ["a payload from a newer version", JSON.stringify({ v: 2, locale: "en" })],
    ["valid JSON without a notification", JSON.stringify({ v: 1, locale: "en" })],
    ["a notification without an actor", JSON.stringify({ v: 1, locale: "en", notification: { id: "n9", kind: "mention", canOpen: true } })],
    ["an unknown locale", JSON.stringify({ v: 1, locale: "fr", notification: mention })],
  ])("still shows a notification for %s", async (_name, text) => {
    await push(text);
    expect(showNotification).toHaveBeenCalledTimes(1);
  });

  it("shows the generic notification when the push has no data", async () => {
    await push(null);
    expect(showNotification).toHaveBeenCalledTimes(1);
    expect(showNotification.mock.calls[0]![0]).toBe("knotebook");
    expect((showNotification.mock.calls[0]![1] as { data: unknown }).data).toEqual({ url: "/" });
  });
});

describe("notificationclick", () => {
  it("looks for uncontrolled windows too", async () => {
    await click({ url: "/" });
    expect(matchAll).toHaveBeenCalledWith({ type: "window", includeUncontrolled: true });
  });

  it("focuses an existing window and asks it to open the target without navigating it", async () => {
    const other = client("https://other.test/x");
    const ours = client(`${origin}/notes/a`);
    matchAll.mockResolvedValue([other, ours]);
    const { closed } = await click({ url: "/notes/note1?comment=c1" });
    expect(closed).toBe(true);
    expect(ours.focus).toHaveBeenCalledTimes(1);
    expect(ours.postMessage).toHaveBeenCalledWith({ type: PUSH_SW_OPEN_MESSAGE, url: "/notes/note1?comment=c1" });
    expect(ours.navigate).not.toHaveBeenCalled();
    expect(other.focus).not.toHaveBeenCalled();
    expect(openWindow).not.toHaveBeenCalled();
  });

  it("opens a window when none of ours exists", async () => {
    matchAll.mockResolvedValue([client("https://other.test/x")]);
    await click({ url: "/notes/note1" });
    expect(openWindow).toHaveBeenCalledWith("/notes/note1");
  });

  it("sends a summary click to the root", async () => {
    await click({ url: "/" });
    expect(openWindow).toHaveBeenCalledWith("/");
  });

  it("ignores a foreign url in the notification data", async () => {
    await click({ url: "https://evil.test" });
    expect(openWindow).toHaveBeenCalledWith("/");
  });
});
