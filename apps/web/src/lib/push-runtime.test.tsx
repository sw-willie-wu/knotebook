import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { PUSH_FOCUS_RESEND_MS, type PushSettingsDto, type PushSubscriptionInput, type PushSubscriptionResultDto } from "@knotebook/shared";
import { fakeSubscription, installFakePush, PUSH_KEY_A, PUSH_KEY_B, type FakePush } from "@/test/push-fixtures";

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (error: Error) => void;
}
function deferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (error: Error) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

let settings: PushSettingsDto;
let puts: PushSubscriptionInput[];
let putImpl: (body: PushSubscriptionInput) => Promise<PushSubscriptionResultDto>;

vi.mock("@/api/push", () => ({
  fetchPushSettings: () => Promise.resolve(settings),
  putPushSubscription: (body: PushSubscriptionInput) => {
    puts.push(body);
    return putImpl(body);
  },
}));

type Runtime = typeof import("./push-runtime");
let runtime: Runtime;
let fake: FakePush;
let writePushEnabled: (userId: string, on: boolean) => void;
let i18n: typeof import("@/i18n").default;

const ok = () => Promise.resolve({ bound: true });
const flush = async () => {
  for (let i = 0; i < 20; i += 1) await Promise.resolve();
};

beforeEach(async () => {
  localStorage.clear();
  settings = { available: true, publicKey: PUSH_KEY_A, agentNotifications: false };
  puts = [];
  putImpl = ok;
  vi.resetModules();
  runtime = await import("./push-runtime");
  ({ writePushEnabled } = await import("./push-device"));
  i18n = (await import("@/i18n")).default;
  await i18n.changeLanguage("en");
});
afterEach(() => {
  fake?.restore();
  vi.useRealTimers();
});

describe("syncPush", () => {
  it("a queued call still runs when the run before it fails", async () => {
    fake = installFakePush({ subscription: fakeSubscription({ key: PUSH_KEY_A }) });
    const first = deferred<PushSubscriptionResultDto>();
    putImpl = (body) => (puts.length === 1 ? first.promise : ok().then((r) => ({ ...r, bound: body.enabled })));
    const a = runtime.syncPush("u-alice", "en");
    const aOutcome = a.then(
      () => "resolved",
      () => "rejected",
    );
    await flush();
    const b = runtime.syncPush("u-alice", "zh-TW");
    first.reject(new Error("boom"));
    expect(await aOutcome).toBe("rejected");
    await expect(b).resolves.toMatchObject({ bound: false });
    expect(puts).toHaveLength(2);
    expect(puts[1]!.locale).toBe("zh-TW");
  });

  it("a call made during a run waits for a later run that sees the new state", async () => {
    fake = installFakePush({ permission: "granted", subscription: fakeSubscription({ key: PUSH_KEY_A }) });
    const first = deferred<PushSubscriptionResultDto>();
    putImpl = (body) => (puts.length === 1 ? first.promise : Promise.resolve({ bound: body.enabled }));
    const a = runtime.syncPush("u-alice", "en");
    await flush();
    expect(puts[0]!.enabled).toBe(false);
    writePushEnabled("u-alice", true);
    let bResolved = false;
    const b = runtime.syncPush("u-alice", "en").then((r) => {
      bResolved = true;
      return r;
    });
    await flush();
    expect(bResolved).toBe(false);
    first.resolve({ bound: false });
    await a;
    const result = await b;
    expect(puts).toHaveLength(2);
    expect(puts[puts.length - 1]!.enabled).toBe(true);
    expect(result.bound).toBe(true);
  });

  it("sends the endpoint even when this user never turned notifications on", async () => {
    fake = installFakePush({ subscription: fakeSubscription({ key: PUSH_KEY_A }) });
    await runtime.syncPush("u-alice", "en");
    expect(puts).toEqual([expect.objectContaining({ endpoint: "https://fcm.googleapis.com/fcm/send/abc", enabled: false })]);
  });

  it("binds when enabled and permission is granted", async () => {
    fake = installFakePush({ permission: "granted", subscription: fakeSubscription({ key: PUSH_KEY_A }) });
    writePushEnabled("u-alice", true);
    const result = await runtime.syncPush("u-alice", "zh-TW");
    expect(puts).toEqual([
      { endpoint: "https://fcm.googleapis.com/fcm/send/abc", keys: { p256dh: "p256dh-value", auth: "auth-value" }, locale: "zh-TW", enabled: true },
    ]);
    expect(result).toEqual({ endpoint: "https://fcm.googleapis.com/fcm/send/abc", bound: true });
  });

  it("treats a denied permission as off", async () => {
    fake = installFakePush({ permission: "denied", subscription: fakeSubscription({ key: PUSH_KEY_A }) });
    writePushEnabled("u-alice", true);
    await runtime.syncPush("u-alice", "en");
    expect(puts[0]!.enabled).toBe(false);
  });

  it("resubscribes when the server key changed", async () => {
    const old = fakeSubscription({ key: PUSH_KEY_B });
    fake = installFakePush({ permission: "granted", subscription: old });
    writePushEnabled("u-alice", true);
    await runtime.syncPush("u-alice", "en");
    expect(old.unsubscribe).toHaveBeenCalledTimes(1);
    expect(fake.subscribe).toHaveBeenCalledTimes(1);
    expect(fake.subscribe.mock.calls[0]![0].userVisibleOnly).toBe(true);
    expect(puts).toHaveLength(1);
    expect(puts[0]!.endpoint).toBe("https://fcm.googleapis.com/fcm/send/new");
  });

  it("does not send when the site has no push", async () => {
    fake = installFakePush({ permission: "granted", subscription: fakeSubscription({ key: PUSH_KEY_A }) });
    writePushEnabled("u-alice", true);
    settings = { available: false, publicKey: null, agentNotifications: false };
    await runtime.syncPush("u-alice", "en");
    expect(puts).toHaveLength(0);
  });

  it("does nothing without a subscription or registration for a user who never enabled", async () => {
    fake = installFakePush({ registration: false });
    await expect(runtime.syncPush("u-alice", "en")).resolves.toEqual({ endpoint: null, bound: false });
    expect(puts).toHaveLength(0);
  });
});

describe("focus reporting", () => {
  function setFocus(visible: boolean, focused: boolean) {
    Object.defineProperty(document, "visibilityState", { value: visible ? "visible" : "hidden", configurable: true });
    vi.spyOn(document, "hasFocus").mockReturnValue(focused);
  }
  afterEach(() => {
    Reflect.deleteProperty(document, "visibilityState");
    vi.restoreAllMocks();
  });
  const messages = (send: ReturnType<typeof vi.fn>) => send.mock.calls.map((c) => JSON.parse(String(c[0])) as { type: string; endpoint: string | null; viewing: boolean });

  it("reports focus after ready and after each sync, and repeats every 12 seconds while viewing", async () => {
    fake = installFakePush({ subscription: fakeSubscription({ key: PUSH_KEY_A }) });
    setFocus(true, true);
    await runtime.syncPush("u-alice", "en");
    vi.useFakeTimers();
    const one = vi.fn();
    const two = vi.fn();
    const detachOne = runtime.attachSocket(one, "u-alice");
    const detachTwo = runtime.attachSocket(two, "u-alice");
    await vi.advanceTimersByTimeAsync(0);
    expect(messages(one)[0]).toEqual({ type: "focus", endpoint: "https://fcm.googleapis.com/fcm/send/abc", viewing: true });
    expect(messages(two).length).toBeGreaterThanOrEqual(1);
    const before = one.mock.calls.length;
    await vi.advanceTimersByTimeAsync(PUSH_FOCUS_RESEND_MS);
    expect(one.mock.calls.length).toBeGreaterThan(before);

    setFocus(true, false);
    window.dispatchEvent(new Event("blur"));
    expect(messages(one).at(-1)!.viewing).toBe(false);
    const afterBlur = one.mock.calls.length;
    await vi.advanceTimersByTimeAsync(PUSH_FOCUS_RESEND_MS * 3);
    expect(one.mock.calls.length).toBe(afterBlur);

    setFocus(false, true);
    document.dispatchEvent(new Event("visibilitychange"));
    expect(messages(one).at(-1)!.viewing).toBe(false);

    setFocus(true, true);
    window.dispatchEvent(new Event("focus"));
    expect(messages(one).at(-1)!.viewing).toBe(true);
    detachOne();
    detachTwo();
  });

  it("stays silent for a socket while there is no endpoint and nothing was sent before", async () => {
    fake = installFakePush({ registration: false });
    setFocus(true, true);
    const send = vi.fn();
    const detach = runtime.attachSocket(send, "u-alice");
    await flush();
    expect(send).not.toHaveBeenCalled();
    detach();
  });
});

describe("attachSocket", () => {
  it("re-syncs on every socket ready", async () => {
    fake = installFakePush({ subscription: fakeSubscription({ key: PUSH_KEY_A }) });
    await runtime.syncPush("u-alice", "en");
    expect(puts).toHaveLength(1);
    const detach = runtime.attachSocket(vi.fn(), "u-alice");
    await vi.waitFor(() => expect(puts).toHaveLength(2));
    detach();
    const detachAgain = runtime.attachSocket(vi.fn(), "u-alice");
    await vi.waitFor(() => expect(puts).toHaveLength(3));
    detachAgain();
    expect(runtime.currentEndpoint()).toBe("https://fcm.googleapis.com/fcm/send/abc");
  });

  it("syncs again with the new locale when the language changes while attached, and stops after detach", async () => {
    fake = installFakePush({ subscription: fakeSubscription({ key: PUSH_KEY_A }) });
    const detach = runtime.attachSocket(vi.fn(), "u-alice");
    await vi.waitFor(() => expect(puts).toHaveLength(1));
    expect(puts[0]!.locale).toBe("en");
    await i18n.changeLanguage("zh-TW");
    await vi.waitFor(() => expect(puts).toHaveLength(2));
    expect(puts[1]!.locale).toBe("zh-TW");
    detach();
    await i18n.changeLanguage("en");
    await flush();
    expect(puts).toHaveLength(2);
  });
});
