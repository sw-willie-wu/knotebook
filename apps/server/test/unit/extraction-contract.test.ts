import { readdirSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { errorBodySchema, extractSuccessSchema, healthSchema } from "../../src/extraction/contract.js";
import { EXAMPLES_DIR, loadExample } from "../helpers/fake-extractor.js";

type Example = Record<string, unknown> & { segments: Array<Record<string, unknown>> };
const done = () => loadExample("extract.done") as Example;

describe("v1 contract examples", () => {
  it("the example set is the one both sides test against", () => {
    expect(readdirSync(EXAMPLES_DIR).sort()).toEqual([
      "error.400.json", "error.401.json", "error.413.json", "error.415.json", "error.422.json", "error.500.json", "error.503.json",
      "extract.done.json", "extract.from-page.json", "extract.huge-params.json", "extract.partial.json", "health.ocr.json", "health.standard.json", "render.json",
    ]);
  });

  it.each(["health.standard", "health.ocr"])("%s passes healthSchema", name => {
    expect(healthSchema.safeParse(loadExample(name)).success).toBe(true);
  });

  it("`resume` may be left out", () => {
    const { resume, ...capabilities } = (loadExample("health.ocr") as { capabilities: Record<string, unknown> }).capabilities;
    expect(resume).toBe(true);
    const health = healthSchema.parse(loadExample("health.ocr"));
    expect(health.capabilities.resume).toBe(true);
    expect(healthSchema.parse({ ...health, capabilities }).capabilities.resume).toBeUndefined();
  });

  it.each(["extract.done", "extract.partial", "extract.huge-params", "extract.from-page"])("%s passes extractSuccessSchema", name => {
    expect(extractSuccessSchema.safeParse(loadExample(name)).success).toBe(true);
  });

  it("extract.partial has ocr and none segments, truncated and warnings", () => {
    const body = extractSuccessSchema.parse(loadExample("extract.partial"));
    expect(new Set(body.segments.map(s => s.source))).toEqual(new Set(["text_layer", "ocr", "none"]));
    expect(body.status).toBe("partial");
    expect(body.truncated).not.toBeNull();
    expect(body.warnings.length).toBeGreaterThan(0);
  });

  it.each(["400", "401", "413", "415", "422", "500", "503"])("error.%s passes errorBodySchema", status => {
    expect(errorBodySchema.safeParse(loadExample(`error.${status}`)).success).toBe(true);
  });

  it("413/415/422 carry tool; the other errors do not", () => {
    for (const s of ["413", "415", "422"]) expect(errorBodySchema.parse(loadExample(`error.${s}`)).tool, s).toBeDefined();
    for (const s of ["400", "401", "500", "503"]) expect(errorBodySchema.parse(loadExample(`error.${s}`)).tool, s).toBeUndefined();
  });
});

describe("extractSuccessSchema limits", () => {
  const seg = (n: number) => ({ kind: "page", number: n, label: "", format: "text", source: "text_layer", text: "x" });

  it("5 000 segments pass, 5 001 fail", () => {
    expect(extractSuccessSchema.safeParse({ ...done(), segments: Array.from({ length: 5000 }, (_, i) => seg(i + 1)) }).success).toBe(true);
    expect(extractSuccessSchema.safeParse({ ...done(), segments: Array.from({ length: 5001 }, (_, i) => seg(i + 1)) }).success).toBe(false);
  });

  it("text of 100 000 code units passes, 100 001 fails (a surrogate pair counts as two)", () => {
    const withText = (text: string) => ({ ...done(), segments: [{ ...seg(1), text }] });
    expect(extractSuccessSchema.safeParse(withText("x".repeat(100_000))).success).toBe(true);
    expect(extractSuccessSchema.safeParse(withText("x".repeat(100_001))).success).toBe(false);
    expect(extractSuccessSchema.safeParse(withText("x".repeat(99_999) + "😀")).success).toBe(false);
  });

  it("label of 200 code units passes, 201 fails", () => {
    expect(extractSuccessSchema.safeParse({ ...done(), segments: [{ ...seg(1), label: "l".repeat(200) }] }).success).toBe(true);
    expect(extractSuccessSchema.safeParse({ ...done(), segments: [{ ...seg(1), label: "l".repeat(201) }] }).success).toBe(false);
  });

  it("two segments with the same (kind, number) fail; same number with another kind passes", () => {
    expect(extractSuccessSchema.safeParse({ ...done(), segments: [seg(1), seg(1)] }).success).toBe(false);
    expect(extractSuccessSchema.safeParse({ ...done(), segments: [seg(1), { ...seg(1), kind: "sheet" }] }).success).toBe(true);
  });

  it("source vlm is not accepted from a v1 extractor", () => {
    const body = done();
    expect(extractSuccessSchema.safeParse({ ...body, segments: [{ ...body.segments[0], source: "vlm" }] }).success).toBe(false);
  });

  it("number 0 fails", () => {
    expect(extractSuccessSchema.safeParse({ ...done(), segments: [seg(0)] }).success).toBe(false);
  });

  it("21 warnings fail", () => {
    const warnings = Array.from({ length: 21 }, () => ({ code: "segment_truncated", message: "m" }));
    expect(extractSuccessSchema.safeParse({ ...done(), warnings: warnings.slice(0, 20) }).success).toBe(true);
    expect(extractSuccessSchema.safeParse({ ...done(), warnings }).success).toBe(false);
  });

  it("an error body with a malformed tool fails", () => {
    const body = loadExample("error.422") as { tool: Record<string, unknown> };
    expect(errorBodySchema.safeParse({ ...body, tool: { ...body.tool, flavor: "gpu" } }).success).toBe(false);
  });
});
