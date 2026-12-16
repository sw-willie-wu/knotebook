/** The embedding sweep starts after `app.listen` (it calls external APIs, so it must not delay boot) and is stopped by the shutdown handler before collab is destroyed. */
import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const here = path.dirname(fileURLToPath(import.meta.url));
const src = readFileSync(path.resolve(here, "../../src/index.ts"), "utf8");

describe("embedding sweep wiring in index.ts", () => {
  it("startEmbeddingSweep is called after app.listen", () => {
    const callAt = src.indexOf("startEmbeddingSweep({");
    expect(callAt).toBeGreaterThan(-1);
    expect(callAt).toBeGreaterThan(src.indexOf(".listen("));
  });
  it("the shutdown handler calls embeddingSweep.stop() before collab.destroy()", () => {
    const onceAt = src.indexOf("process.once(");
    const stopAt = src.indexOf("embeddingSweep.stop()", onceAt);
    expect(stopAt).toBeGreaterThan(onceAt);
    expect(stopAt).toBeLessThan(src.indexOf(".destroy()", onceAt));
  });
});
