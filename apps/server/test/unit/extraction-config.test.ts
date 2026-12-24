import { describe, expect, it } from "vitest";
import { loadConfig } from "../../src/config.js";
import { parseExtractorEnv } from "../../src/extraction/config.js";

const SECRET = "s".repeat(32);
const valid = { DATABASE_URL: "postgres://u:p@localhost:5432/db", APP_SECRET: "a".repeat(64), PUBLIC_URL: "https://notes.example.com" };

describe("parseExtractorEnv", () => {
  it("neither set -> null", () => {
    expect(parseExtractorEnv(undefined, undefined)).toBeNull();
  });

  it("empty strings count as unset", () => {
    expect(parseExtractorEnv("", "")).toBeNull();
    expect(parseExtractorEnv("", undefined)).toBeNull();
    expect(() => parseExtractorEnv("http://extractor:8080", "")).toThrow(/EXTRACTOR_URL.*EXTRACTOR_SECRET/);
    expect(() => parseExtractorEnv("", SECRET)).toThrow(/EXTRACTOR_URL.*EXTRACTOR_SECRET/);
  });

  it("only one set -> throws", () => {
    expect(() => parseExtractorEnv("http://extractor:8080", undefined)).toThrow(/^設定錯誤：.*EXTRACTOR_URL.*EXTRACTOR_SECRET/);
    expect(() => parseExtractorEnv(undefined, SECRET)).toThrow(/^設定錯誤：.*EXTRACTOR_URL.*EXTRACTOR_SECRET/);
  });

  it("a 31-character secret -> throws; 32 is accepted", () => {
    expect(() => parseExtractorEnv("http://extractor:8080", "s".repeat(31))).toThrow(/^設定錯誤：EXTRACTOR_SECRET/);
    expect(parseExtractorEnv("http://extractor:8080", SECRET)?.secret).toBe(SECRET);
  });

  it("a URL that is not http/https, or not a URL -> throws", () => {
    for (const bad of ["ftp://extractor:8080", "extractor:8080", "not a url", "file:///tmp/x"]) {
      expect(() => parseExtractorEnv(bad, SECRET), bad).toThrow(/^設定錯誤：EXTRACTOR_URL/);
    }
  });

  it("a secret that is not visible ASCII -> throws without echoing it; hex and printable ASCII pass", () => {
    const cases = ["密".repeat(32), "é".repeat(32), ` ${SECRET}`, `${SECRET} `, `${"s".repeat(16)} ${"s".repeat(16)}`, `${SECRET}\t`];
    for (const bad of cases) {
      let message = "";
      try { parseExtractorEnv("http://extractor:8080", bad); } catch (err) { message = (err as Error).message; }
      expect(message, JSON.stringify(bad)).toMatch(/^設定錯誤：EXTRACTOR_SECRET.*ASCII/);
      expect(message).not.toContain(bad.trim());
    }
    expect(parseExtractorEnv("http://extractor:8080", "0123456789abcdef".repeat(4))?.secret).toBe("0123456789abcdef".repeat(4));
    expect(parseExtractorEnv("http://extractor:8080", "!~#$%&'()*+,-./:;<=>?@[]^_`{|}0123")?.secret).toHaveLength(34);
  });

  it("a URL with a path, query, fragment or credentials -> throws; an origin with or without a trailing slash passes", () => {
    for (const bad of ["http://gateway/extractor", "http://extractor:8080/v1/", "http://extractor:8080/?x=1", "http://extractor:8080/#a", "http://user:pass@extractor:8080", "http://user@extractor:8080"]) {
      expect(() => parseExtractorEnv(bad, SECRET), bad).toThrow(/^設定錯誤：EXTRACTOR_URL/);
    }
    expect(parseExtractorEnv("http://extractor:8080/", SECRET)?.url.href).toBe("http://extractor:8080/");
  });

  it("the URL error does not echo the value (it could carry credentials)", () => {
    let message = "";
    try { parseExtractorEnv("http://user:hunter2@extractor:8080", SECRET); } catch (err) { message = (err as Error).message; }
    expect(message).toMatch(/^設定錯誤：EXTRACTOR_URL/);
    expect(message).not.toContain("hunter2");
  });

  it("both valid -> { url, secret }", () => {
    expect(parseExtractorEnv("http://extractor:8080", SECRET)).toEqual({ url: new URL("http://extractor:8080"), secret: SECRET });
    expect(parseExtractorEnv("https://extractor.internal", SECRET)?.url.protocol).toBe("https:");
  });
});

describe("loadConfig carries the extractor setting", () => {
  it("unset -> null", () => {
    expect(loadConfig(valid).extractor).toBeNull();
  });

  it("both set -> parsed", () => {
    expect(loadConfig({ ...valid, EXTRACTOR_URL: "http://extractor:8080", EXTRACTOR_SECRET: SECRET }).extractor)
      .toEqual({ url: new URL("http://extractor:8080"), secret: SECRET });
  });

  it("half-configured blocks startup", () => {
    expect(() => loadConfig({ ...valid, EXTRACTOR_URL: "http://extractor:8080" })).toThrow(/EXTRACTOR_SECRET/);
  });
});
