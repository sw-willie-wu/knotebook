import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applicationServerKeyMatches,
  markPushAnswered,
  pushAnsweredKey,
  pushEnabledKey,
  readPushAnswered,
  pushToggleState,
  readPushDeviceState,
  readPushEnabled,
  readPushEnvironment,
  writePushEnabled,
  type PushEnvironment,
} from "./push-device";
import { fakeSubscription, installFakePush, PUSH_KEY_A, PUSH_KEY_B } from "@/test/push-fixtures";

describe("push-device storage", () => {
  beforeEach(() => localStorage.clear());

  it("keeps enabled and answered per user", () => {
    writePushEnabled("u-alice", true);
    markPushAnswered("u-alice");
    expect(readPushEnabled("u-alice")).toBe(true);
    expect(readPushAnswered("u-alice")).toBe(true);
    expect(readPushEnabled("u-bob")).toBe(false);
    expect(readPushAnswered("u-bob")).toBe(false);
    expect(localStorage.getItem(pushEnabledKey("u-alice"))).not.toBeNull();
    expect(pushAnsweredKey("u-alice")).not.toBe(pushEnabledKey("u-alice"));
  });

  it("turning off removes the flag", () => {
    writePushEnabled("u-alice", true);
    writePushEnabled("u-alice", false);
    expect(readPushEnabled("u-alice")).toBe(false);
  });
});

describe("readPushEnvironment", () => {
  const originalUa = navigator.userAgent;
  afterEach(() => {
    vi.unstubAllGlobals();
    Object.defineProperty(navigator, "userAgent", { value: originalUa, configurable: true });
    Reflect.deleteProperty(navigator, "standalone");
  });

  function setUa(ua: string) {
    Object.defineProperty(navigator, "userAgent", { value: ua, configurable: true });
  }
  const IPHONE = "Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 Mobile/15E148";

  it("an iPhone outside standalone mode needs the home screen first", () => {
    const fake = installFakePush();
    setUa(IPHONE);
    vi.stubGlobal("matchMedia", () => ({ matches: false }));
    expect(readPushEnvironment()).toEqual({ secure: true, iosNotStandalone: true, supported: true });
    fake.restore();
  });

  it("an iPhone in standalone mode is fine", () => {
    const fake = installFakePush();
    setUa(IPHONE);
    vi.stubGlobal("matchMedia", (q: string) => ({ matches: q.includes("standalone") }));
    expect(readPushEnvironment().iosNotStandalone).toBe(false);
    fake.restore();
  });

  it("an insecure context is reported", () => {
    const fake = installFakePush({ secure: false });
    expect(readPushEnvironment().secure).toBe(false);
    fake.restore();
  });
});

describe("applicationServerKeyMatches", () => {
  it("compares a base64url key with the subscription's ArrayBuffer key", () => {
    const sub = fakeSubscription({ key: PUSH_KEY_A });
    expect(applicationServerKeyMatches(sub as unknown as PushSubscription, PUSH_KEY_A)).toBe(true);
    expect(applicationServerKeyMatches(sub as unknown as PushSubscription, PUSH_KEY_B)).toBe(false);
  });

  it("a subscription without a key never matches", () => {
    const sub = fakeSubscription();
    expect(applicationServerKeyMatches(sub as unknown as PushSubscription, PUSH_KEY_A)).toBe(false);
  });
});

describe("pushToggleState", () => {
  const ok: PushEnvironment = { secure: true, iosNotStandalone: false, supported: true };
  const base = { env: ok, available: true, permission: "default" as NotificationPermission, enabledLocal: false, hasSubscription: false };

  it("a plain default state is operable and unchecked", () => {
    expect(pushToggleState(base)).toEqual({ checked: false, disabled: false, reason: null });
  });

  it("an insecure context needs HTTPS", () => {
    expect(pushToggleState({ ...base, env: { ...ok, secure: false } })).toEqual({ checked: false, disabled: true, reason: "needsHttps" });
  });

  it("http wins over iOS-not-standalone", () => {
    const env = { secure: false, iosNotStandalone: true, supported: false };
    expect(pushToggleState({ ...base, env }).reason).toBe("needsHttps");
  });

  it("iOS outside the home screen asks for the home screen even without PushManager", () => {
    const env = { secure: true, iosNotStandalone: true, supported: false };
    expect(pushToggleState({ ...base, env })).toEqual({ checked: false, disabled: true, reason: "addToHomeScreen" });
  });

  it("an unsupported browser is disabled", () => {
    expect(pushToggleState({ ...base, env: { ...ok, supported: false } })).toEqual({ checked: false, disabled: true, reason: "unsupported" });
  });

  it("a server without push says the site has it off", () => {
    expect(pushToggleState({ ...base, available: false })).toEqual({ checked: false, disabled: true, reason: "serverOff" });
  });

  it("denied is disabled and unchecked even when the flag is on", () => {
    expect(pushToggleState({ ...base, permission: "denied", enabledLocal: true, hasSubscription: true })).toEqual({
      checked: false,
      disabled: true,
      reason: "denied",
    });
  });

  it("the flag without a subscription needs re-enabling and stays operable", () => {
    expect(pushToggleState({ ...base, permission: "granted", enabledLocal: true, hasSubscription: false })).toEqual({
      checked: false,
      disabled: false,
      reason: "needsReenable",
    });
  });

  it("is checked only with both the flag and a subscription", () => {
    expect(pushToggleState({ ...base, permission: "granted", enabledLocal: true, hasSubscription: true })).toEqual({ checked: true, disabled: false, reason: null });
    expect(pushToggleState({ ...base, permission: "granted", enabledLocal: false, hasSubscription: true }).checked).toBe(false);
  });
});

describe("readPushDeviceState", () => {
  afterEach(() => vi.unstubAllGlobals());

  it("reports the permission and the actual browser subscription", async () => {
    const fake = installFakePush({ permission: "granted", subscription: fakeSubscription({ key: PUSH_KEY_A }) });
    expect(await readPushDeviceState()).toEqual({ permission: "granted", hasSubscription: true });
    fake.state.subscription = null;
    expect(await readPushDeviceState()).toEqual({ permission: "granted", hasSubscription: false });
    fake.restore();
  });

  it("without a registration there is no subscription", async () => {
    const fake = installFakePush({ permission: "default", registration: false });
    expect(await readPushDeviceState()).toEqual({ permission: "default", hasSubscription: false });
    fake.restore();
  });

  it("a browser without the APIs reads as denied with no subscription", async () => {
    expect(await readPushDeviceState()).toEqual({ permission: "denied", hasSubscription: false });
  });
});
