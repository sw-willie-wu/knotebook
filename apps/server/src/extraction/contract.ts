import { z } from "zod";

export const MAX_SEGMENTS = 5_000;
export const MAX_SEGMENT_TEXT = 100_000;
export const MAX_LABEL = 200;
export const MAX_WARNINGS = 20;

// Bounded to the Postgres smallint / integer columns they are stored in, so an out-of-range value is a bad response, not a failed insert.
const smallint = z.number().int().max(32_767);
const int32 = z.number().int().max(2_147_483_647);

const flavorSchema = z.enum(["standard", "ocr"]);
const segmentKindSchema = z.enum(["page", "slide", "sheet", "section"]);
// `vlm` is reserved in the segments table, but a v1 extractor never sends it.
const segmentSourceSchema = z.enum(["text_layer", "ocr", "none"]);

export const toolSchema = z.object({
  name: z.string(),
  release: z.string(),
  extractor_version: smallint.min(1),
  flavor: flavorSchema,
});

export const healthSchema = z.object({
  schema_version: z.literal(1),
  spec_versions: z.array(z.number().int()),
  tool: toolSchema,
  engines: z.record(z.string(), z.string().nullable()),
  capabilities: z.object({
    formats: z.array(z.string()),
    ocr: z.boolean(),
    render: z.boolean(),
    resume: z.boolean().optional(),
  }),
  limits: z.object({
    max_body_bytes: z.number().int().positive(),
    max_render_pages: z.number().int().positive(),
  }),
});

const segmentSchema = z.object({
  kind: segmentKindSchema,
  number: int32.min(1),
  // JS string length is UTF-16 code units, the unit the extractor truncates in.
  label: z.string().max(MAX_LABEL),
  format: z.enum(["text", "markdown"]),
  source: segmentSourceSchema,
  text: z.string().max(MAX_SEGMENT_TEXT),
});

export const extractSuccessSchema = z.object({
  schema_version: z.literal(1),
  tool: toolSchema,
  status: z.enum(["done", "partial"]),
  page_count: int32.min(0).nullable(),
  segments: z.array(segmentSchema).max(MAX_SEGMENTS),
  pages_without_text: z.array(int32.min(1)),
  truncated: z.object({
    reason: z.enum(["max_pages", "max_chars", "max_segments", "time"]),
    at: z.object({ kind: segmentKindSchema, number: int32.min(1) }),
  }).nullable(),
  warnings: z.array(z.object({ code: z.string(), message: z.string() })).max(MAX_WARNINGS),
}).superRefine((body, ctx) => {
  const seen = new Set<string>();
  body.segments.forEach((s, i) => {
    const key = `${s.kind}:${s.number}`;
    if (seen.has(key)) ctx.addIssue({ code: z.ZodIssueCode.custom, path: ["segments", i], message: `duplicate segment ${key}` });
    seen.add(key);
  });
});

export const errorBodySchema = z.object({
  schema_version: z.literal(1),
  tool: toolSchema.optional(),
  error: z.object({ code: z.string(), message: z.string() }),
});

export type Flavor = z.infer<typeof flavorSchema>;
export type SegmentKind = z.infer<typeof segmentKindSchema>;
export type SegmentSource = z.infer<typeof segmentSourceSchema>;
export type ExtractorTool = z.infer<typeof toolSchema>;
export type ExtractorHealth = z.infer<typeof healthSchema>;
export type ExtractSuccess = z.infer<typeof extractSuccessSchema>;
export type ExtractSegment = z.infer<typeof segmentSchema>;
