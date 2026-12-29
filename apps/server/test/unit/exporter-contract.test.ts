import { readdirSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseExporterEnv } from "../../src/exporter/config.js";
import { exporterErrorSchema, exporterHealthSchema, filterKnownFormats } from "../../src/exporter/contract.js";

const EXAMPLES_DIR = join(dirname(fileURLToPath(import.meta.url)), "../../../exporter/contract/v1/examples");
const SECRET = "a".repeat(32);

describe("parseExporterEnv", () => {
  it("returns null when both URL and secret are omitted or empty", () => {
    expect(parseExporterEnv(undefined, undefined)).toBeNull();
    expect(parseExporterEnv("", "")).toBeNull();
  });

  it("rejects partial configuration, bad URLs, paths/credentials, and weak secrets", () => {
    expect(() => parseExporterEnv("http://exporter:8080", undefined)).toThrow(/EXPORTER_URL.*EXPORTER_SECRET/);
    expect(() => parseExporterEnv(undefined, SECRET)).toThrow(/EXPORTER_URL.*EXPORTER_SECRET/);
    expect(() => parseExporterEnv("ftp://exporter:8080", SECRET)).toThrow(/http/);
    expect(() => parseExporterEnv("http://exporter:8080/v1", SECRET)).toThrow(/bare origin/);
    expect(() => parseExporterEnv("http://user:pass@exporter:8080", SECRET)).toThrow(/bare origin/);
    expect(() => parseExporterEnv("http://exporter:8080", "short")).toThrow(/32/);
    expect(() => parseExporterEnv("http://exporter:8080", `${"a".repeat(31)} `)).toThrow(/ASCII/);
  });

  it("accepts a valid bare origin and 32+ visible ASCII secret", () => {
    const parsed = parseExporterEnv("http://exporter:8080/", SECRET);
    expect(parsed).toEqual({ url: new URL("http://exporter:8080"), secret: SECRET });
  });
});

describe("exporter v1 contract examples", () => {
  it("parses every JSON fixture in apps/exporter/contract/v1/examples/", () => {
    const files = readdirSync(EXAMPLES_DIR).filter(f => f.endsWith(".json")).sort();
    expect(files.length).toBeGreaterThanOrEqual(8);
    for (const file of files) {
      const json = JSON.parse(readFileSync(join(EXAMPLES_DIR, file), "utf8"));
      if (file.startsWith("health.")) {
        const res = exporterHealthSchema.safeParse(json);
        expect(res.success, file).toBe(true);
        if (res.success) {
          expect(filterKnownFormats(res.data.capabilities.formats).length).toBeGreaterThan(0);
        }
      } else if (file.startsWith("error.")) {
        const res = exporterErrorSchema.safeParse(json);
        expect(res.success, file).toBe(true);
      }
    }
  });
});
