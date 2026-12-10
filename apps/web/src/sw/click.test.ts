import { describe, expect, it } from "vitest";
import { clickUrl, pickClient, type ClientInfo } from "./click";

describe("clickUrl", () => {
  it("keeps a same-origin path as is", () => {
    expect(clickUrl({ url: "/notes/x?comment=y" })).toBe("/notes/x?comment=y");
  });

  it("falls back to the root for anything else", () => {
    expect(clickUrl({ url: "//evil.test" })).toBe("/");
    expect(clickUrl({ url: "/\\evil.test" })).toBe("/");
    expect(clickUrl({ url: "/\t/evil.test" })).toBe("/");
    expect(clickUrl({ url: "https://evil.test" })).toBe("/");
    expect(clickUrl({ url: 5 })).toBe("/");
    expect(clickUrl(null)).toBe("/");
    expect(clickUrl(undefined)).toBe("/");
  });

  it("sends a summary notification to the root", () => {
    expect(clickUrl({ url: "/" })).toBe("/");
  });
});

describe("pickClient", () => {
  const c = (url: string, focused: boolean, visibilityState: string): ClientInfo => ({ url, focused, visibilityState });
  const origin = "https://kn.example";

  it("prefers a focused window, then a visible one, then the first", () => {
    expect(pickClient([c(`${origin}/a`, false, "hidden"), c(`${origin}/b`, true, "visible"), c(`${origin}/c`, false, "visible")], origin)).toBe(1);
    expect(pickClient([c(`${origin}/a`, false, "hidden"), c(`${origin}/c`, false, "visible")], origin)).toBe(1);
    expect(pickClient([c(`${origin}/a`, false, "hidden"), c(`${origin}/c`, false, "hidden")], origin)).toBe(0);
  });

  it("ignores other origins and returns null when nothing matches", () => {
    expect(pickClient([c("https://other.test/a", true, "visible"), c(`${origin}/b`, false, "hidden")], origin)).toBe(1);
    expect(pickClient([c("https://other.test/a", true, "visible")], origin)).toBeNull();
    expect(pickClient([], origin)).toBeNull();
  });
});
