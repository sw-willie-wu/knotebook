import { describe, expect, it } from "vitest";
import { isAllowedPushEndpoint } from "../../src/push/endpoint.js";

describe("isAllowedPushEndpoint", () => {
  it.each([
    "https://fcm.googleapis.com/fcm/send/abc",
    "https://updates.push.services.mozilla.com/wpush/v2/abc",
    "https://web.push.apple.com/abc",
    "https://api.sandbox.push.apple.com/abc",
    "https://a.b.push.services.mozilla.com/abc",
    "https://wns2-par02p.notify.windows.com/w/?token=abc",
  ])("allows %s", url => {
    expect(isAllowedPushEndpoint(url)).toBe(true);
  });

  it.each([
    "http://fcm.googleapis.com/x",
    "https://fcm.googleapis.com.evil.test/x",
    "https://evilfcm.googleapis.com/x",
    "https://notify.windows.com.evil.test/x",
    "https://evilnotify.windows.com/x",
    "https://user:pw@fcm.googleapis.com/x",
    "https://fcm.googleapis.com:8443/x",
    "https://127.0.0.1/x",
    "https://push.services.mozilla.com/x",
    "https://push.apple.com/x",
    "https://evilpush.apple.com/x",
    "https://evilpush.services.mozilla.com/x",
    "https://push.apple.com.evil.test/x",
    "https://updates.push.services.mozilla.com.evil.test/x",
    "http://web.push.apple.com/x",
    `https://fcm.googleapis.com/${"a".repeat(2049)}`,
    "not a url",
    "",
  ])("rejects %s", url => {
    expect(isAllowedPushEndpoint(url)).toBe(false);
  });

  it("accepts an endpoint of exactly the maximum length and rejects one more character", () => {
    const base = "https://fcm.googleapis.com/";
    expect(isAllowedPushEndpoint(base + "a".repeat(2048 - base.length))).toBe(true);
    expect(isAllowedPushEndpoint(base + "a".repeat(2049 - base.length))).toBe(false);
  });
});
