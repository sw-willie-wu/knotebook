import { describe, expect, it } from "vitest";
import { CHAT_ROUTE, chatPath, isChatPath } from "./chat-path";

describe("chat paths", () => {
  it("chatPath builds /chat/<id> and encodes the id", () => {
    expect(chatPath("11111111-1111-4111-8111-111111111111")).toBe("/chat/11111111-1111-4111-8111-111111111111");
    expect(chatPath("a/b c")).toBe("/chat/a%2Fb%20c");
  });

  it("the route pattern takes one id segment", () => {
    expect(CHAT_ROUTE).toBe("/chat/:id");
  });

  it.each([
    ["/chat/11111111-1111-4111-8111-111111111111", true],
    ["/chat/not-a-uuid", true],
    ["/chat", false],
    ["/chat/", false],
    ["/chat/a/b", false],
    ["/notes/11111111-1111-4111-8111-111111111111", false],
    ["/", false],
  ])("isChatPath(%s) -> %s", (pathname, expected) => {
    expect(isChatPath(pathname)).toBe(expected);
  });
});
