import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  applicationServerKeyMatches,
  markPushAnswered,
  pushAnsweredKey,
  pushEnabledKey,
  readPushAnswered,
  readPushEnabled,
  readPushEnvironment,
  writePushEnabled,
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
