import { describe, it, expect } from "vitest";
import { toPushLocale } from "./push.js";

describe("toPushLocale", () => {
  it("maps zh variants to zh-TW and everything else to en", () => {
    expect(toPushLocale("zh-TW")).toBe("zh-TW");
    expect(toPushLocale("zh")).toBe("zh-TW");
    expect(toPushLocale("en-US")).toBe("en");
    expect(toPushLocale("fr")).toBe("en");
  });
});
