import { describe, expect, it } from "vitest";
import { INLINE_IMAGE_TYPE, inlineImagePropSchema } from "./inline-image.js";
import { createHeadlessNoteSchema } from "./note-schema-config.js";

describe("inlineImage constants", () => {
  it("IP1 the prop defaults are an empty url, name and uploadKey and a 160px width", () => {
    expect(inlineImagePropSchema).toEqual({ url: { default: "" }, name: { default: "" }, width: { default: 160 }, uploadKey: { default: "" } });
  });

  it("IP2 the inline content type is inlineImage", () => {
    expect(INLINE_IMAGE_TYPE).toBe("inlineImage");
  });

  it("IP3 the headless schema registers inlineImage with the literal type and no content", () => {
    const config = createHeadlessNoteSchema("http://localhost/").inlineContentSchema.inlineImage;
    // These annotations fail typecheck:test if the config's type widens to string.
    const type: "inlineImage" = config.type;
    const content: "none" = config.content;
    expect({ type, content }).toEqual({ type: "inlineImage", content: "none" });
  });
});
