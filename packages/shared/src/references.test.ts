import { describe, expect, it } from "vitest";
import { isSafeLinkUrl, isSpaceLibraryMember, linkHostLabel, normalizeLinkTitle, normalizeLinkUrl } from "./references.js";

describe("references", () => {
  it("normalizes host case, default port, empty path and IDN; keeps trailing slash, path case, query order and fragment", () => {
    expect(normalizeLinkUrl("HTTPS://Example.COM:443")).toEqual({ ok: true, url: "https://example.com/" });
    expect(normalizeLinkUrl(" https://bücher.example/a ")).toEqual({ ok: true, url: "https://xn--bcher-kva.example/a" });
    expect(normalizeLinkUrl("\u3000https://a.example/")).toEqual({ ok: true, url: "https://a.example/" });
    const keep = ["https://a.example/x/", "https://a.example/X", "https://a.example/?b=2&a=1", "https://a.example/#top", "http://a.example/"];
    for (const u of keep) expect(normalizeLinkUrl(u)).toEqual({ ok: true, url: u });
    expect(normalizeLinkUrl("https://a.example/x")).not.toEqual(normalizeLinkUrl("https://a.example/x/"));
    expect([normalizeLinkUrl("http://a.example/"), normalizeLinkUrl("https://a.example/")])
      .toEqual([{ ok: true, url: "http://a.example/" }, { ok: true, url: "https://a.example/" }]);
  });

  it("rejects other schemes, credentials, unparsable input and URLs over 2000 characters after normalization", () => {
    expect(normalizeLinkUrl("javascript:alert(1)")).toEqual({ ok: false, reason: "scheme" });
    expect(normalizeLinkUrl("ftp://a.example/")).toEqual({ ok: false, reason: "scheme" });
    expect(normalizeLinkUrl("https://u:p@a.example/")).toEqual({ ok: false, reason: "credentials" });
    expect(normalizeLinkUrl("https://u@a.example/")).toEqual({ ok: false, reason: "credentials" });
    expect(normalizeLinkUrl("https://:p@a.example/")).toEqual({ ok: false, reason: "credentials" });
    expect(normalizeLinkUrl("not a url")).toEqual({ ok: false, reason: "invalid" });
    const base = "https://a.example/";
    expect(normalizeLinkUrl(base + "a".repeat(2000 - base.length)).ok).toBe(true);
    expect(normalizeLinkUrl(base + "a".repeat(2001 - base.length))).toEqual({ ok: false, reason: "too_long" });
    // A space is percent-encoded by the parser, so the cap is measured on the stored form, not the input.
    expect(normalizeLinkUrl(base + " ".repeat(700) + "a".repeat(2000 - base.length - 700))).toEqual({ ok: false, reason: "too_long" });
  });

  it("titles: trimmed, empty means none, 200 code points max", () => {
    expect(normalizeLinkTitle("  ")).toEqual({ ok: true, title: null });
    expect(normalizeLinkTitle(undefined)).toEqual({ ok: true, title: null });
    expect(normalizeLinkTitle(" 規格 ")).toEqual({ ok: true, title: "規格" });
    expect(normalizeLinkTitle("😀".repeat(200))).toEqual({ ok: true, title: "😀".repeat(200) });
    expect(normalizeLinkTitle("a\u0000b")).toEqual({ ok: false });
    expect(normalizeLinkTitle("a\uD800")).toEqual({ ok: false });
    expect(normalizeLinkTitle("a".repeat(201))).toEqual({ ok: false });
  });

  it("isSafeLinkUrl and linkHostLabel", () => {
    expect(isSafeLinkUrl("https://a.example/")).toBe(true);
    expect(isSafeLinkUrl("javascript:alert(1)")).toBe(false);
    expect(isSafeLinkUrl("data:text/html,x")).toBe(false);
    expect(linkHostLabel("https://xn--bcher-kva.example/a")).toBe("xn--bcher-kva.example");
  });

  it("library membership: edit, or manage group with read", () => {
    const p = (read: boolean, edit: boolean, manageGroup: boolean) => ({ read, edit, manageGroup });
    expect(isSpaceLibraryMember(p(true, true, false))).toBe(true);
    expect(isSpaceLibraryMember(p(true, false, true))).toBe(true);
    expect(isSpaceLibraryMember(p(false, false, true))).toBe(false);
    expect(isSpaceLibraryMember(p(true, false, false))).toBe(false);
  });
});
