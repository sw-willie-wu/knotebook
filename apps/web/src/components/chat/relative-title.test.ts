import { describe, expect, it } from "vitest";
import { singleLineTitle } from "./relative-title";

describe("singleLineTitle", () => {
  it("turns each kind of line break into one space", () => {
    expect(singleLineTitle("a\r\nb", "New chat")).toBe("a b");
    expect(singleLineTitle("a\rb", "New chat")).toBe("a b");
    expect(singleLineTitle("a\nb", "New chat")).toBe("a b");
    expect(singleLineTitle("a\n\nb", "New chat")).toBe("a  b");
    expect(singleLineTitle("a\u2028b\u2029c\u0085d\ve\ff", "New chat")).toBe("a b c d e f");
  });

  it("keeps a one-line title as it is", () => {
    expect(singleLineTitle("  What changed in the plan?", "New chat")).toBe("  What changed in the plan?");
  });

  it("shows the fallback before the first question and for a title of only line breaks", () => {
    expect(singleLineTitle(null, "New chat")).toBe("New chat");
    expect(singleLineTitle("\r\n", "New chat")).toBe("New chat");
  });
});
