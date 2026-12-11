import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { PushSettingsDto, PushSubscriptionInput, PushSubscriptionResultDto } from "@knotebook/shared";
import source from "./push-enable.ts?raw";
import { fakeSubscription, installFakePush, PUSH_KEY_A, type FakePush } from "@/test/push-fixtures";
import type { PushEnvironment } from "./push-device";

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

let enable: typeof import("./push-enable");
let device: typeof import("./push-device");
let runtime: typeof import("./push-runtime");
let fake: FakePush;
let register: ReturnType<typeof vi.fn>;

const NEW_ENDPOINT = "https://fcm.googleapis.com/fcm/send/new";
const ok = (body: PushSubscriptionInput) => Promise.resolve({ bound: body.enabled });
const flush = async () => {
  for (let i = 0; i < 30; i += 1) await Promise.resolve();
};

function install(permission: NotificationPermission = "default") {
  fake = installFakePush({ permission });
  register = vi.fn(() => Promise.resolve({}));
  Object.assign(navigator.serviceWorker, {
    register,
    ready: navigator.serviceWorker.getRegistration("/"),
  });
}

beforeEach(async () => {
  localStorage.clear();
  settings = { available: true, publicKey: PUSH_KEY_A, agentNotifications: false };
  puts = [];
  putImpl = ok;
  vi.resetModules();
  enable = await import("./push-enable");
  device = await import("./push-device");
  runtime = await import("./push-runtime");
  await (await import("@/i18n")).default.changeLanguage("en");
});
afterEach(() => fake?.restore());

const env = (over: Partial<PushEnvironment> = {}): PushEnvironment => ({ secure: true, iosNotStandalone: false, supported: true, ...over });
const allTrue = { env: env(), permission: "default" as NotificationPermission, answered: false, available: true };

describe("shouldShowPushPrompt", () => {
  it("shows only when every condition holds", async () => {
    expect(enable.shouldShowPushPrompt(allTrue)).toBe(true);
  });

  it.each([
    ["not a secure context", { env: env({ secure: false }) }],
    ["an iOS browser outside the home screen", { env: env({ iosNotStandalone: true }) }],
    ["push is unsupported", { env: env({ supported: false }) }],
    ["permission was already decided", { permission: "denied" as NotificationPermission }],
    ["permission was already granted", { permission: "granted" as NotificationPermission }],
    ["this user answered on this device", { answered: true }],
    ["the site has no push", { available: false }],
    ["the settings have not loaded", { available: undefined }],
  ])("hides when %s", (_name, over) => {
    expect(enable.shouldShowPushPrompt({ ...allTrue, ...over })).toBe(false);
  });
});

describe("enablePush", () => {
  it("returns denied without registering a service worker", async () => {
    install();
    const result = await enable.enablePush("u-alice", "en", Promise.resolve("denied"));
    expect(result).toBe("denied");
    expect(register).not.toHaveBeenCalled();
    expect(puts).toEqual([]);
  });

  it("returns failed and clears the local flag when subscribing throws", async () => {
    install("granted");
    fake.subscribe.mockRejectedValueOnce(new Error("no push service"));
    const result = await enable.enablePush("u-alice", "en", Promise.resolve("granted"));
    expect(result).toBe("failed");
    expect(device.readPushEnabled("u-alice")).toBe(false);
    expect(puts.some((p) => p.enabled)).toBe(false);
  });

  it("returns failed when the server does not bind the subscription", async () => {
    install("granted");
    putImpl = () => Promise.resolve({ bound: false });
    expect(await enable.enablePush("u-alice", "en", Promise.resolve("granted"))).toBe("failed");
    expect(device.readPushEnabled("u-alice")).toBe(false);
  });

  it("registers the service worker at the root and binds the subscription", async () => {
    install("granted");
    const result = await enable.enablePush("u-alice", "zh-TW", Promise.resolve("granted"));
    expect(result).toBe("enabled");
    expect(register).toHaveBeenCalledWith("/sw.js", { scope: "/" });
    expect(puts).toEqual([expect.objectContaining({ endpoint: NEW_ENDPOINT, enabled: true, locale: "zh-TW" })]);
    expect(device.readPushEnabled("u-alice")).toBe(true);
  });

  it("an attached socket hears the new endpoint as soon as notifications are turned on", async () => {
    install("granted");
    const send = vi.fn();
    runtime.attachSocket(send, "u-alice");
    await flush();
    expect(send).not.toHaveBeenCalled();
    await enable.enablePush("u-alice", "en", Promise.resolve("granted"));
    const heard = send.mock.calls.map(([data]) => JSON.parse(data as string) as { type: string; endpoint: string | null; viewing: boolean });
    expect(heard).toContainEqual({ type: "focus", endpoint: NEW_ENDPOINT, viewing: expect.any(Boolean) });
  });

  it("turning on while an older sync is in flight still ends bound", async () => {
    install("granted");
    fake.state.subscription = fakeSubscription({ endpoint: NEW_ENDPOINT, key: PUSH_KEY_A });
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    putImpl = (body) => (puts.length === 1 ? gate.then(() => ({ bound: body.enabled })) : ok(body));
    const older = runtime.syncPush("u-alice", "en");
    await flush();
    expect(puts[0]!.enabled).toBe(false);
    const pending = enable.enablePush("u-alice", "en", Promise.resolve("granted"));
    await flush();
    release();
    await older;
    expect(await pending).toBe("enabled");
    expect(puts.at(-1)!.enabled).toBe(true);
  });

  it("never calls the subscription API directly", () => {
    expect(source).not.toContain("putPushSubscription");
  });
});

describe("disablePush", () => {
  it("turns the server row off, drops the subscription, then reports no endpoint", async () => {
    install("granted");
    await enable.enablePush("u-alice", "en", Promise.resolve("granted"));
    const send = vi.fn();
    runtime.attachSocket(send, "u-alice");
    await flush();
    send.mockClear();
    puts.length = 0;
    const sub = fake.state.subscription!;
    sub.unsubscribe.mockImplementation(() => {
      fake.state.subscription = null;
      return Promise.resolve(true);
    });
    await enable.disablePush("u-alice", "en");
    expect(device.readPushEnabled("u-alice")).toBe(false);
    expect(puts[0]).toEqual(expect.objectContaining({ endpoint: NEW_ENDPOINT, enabled: false }));
    expect(sub.unsubscribe).toHaveBeenCalledTimes(1);
    const last = JSON.parse(send.mock.calls.at(-1)![0] as string) as { endpoint: string | null };
    expect(last.endpoint).toBeNull();
  });
});
