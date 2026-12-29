import { z } from "zod";
import { EXPORTER_FORMATS, type ExporterFormat } from "@knotebook/shared";

const formatSet = new Set<string>(EXPORTER_FORMATS);

export const exporterToolSchema = z.object({
  name: z.string().min(1),
  release: z.string().min(1),
  exporter_version: z.string().min(1),
  flavor: z.string().min(1),
});

export const exporterHealthSchema = z.object({
  schema_version: z.literal(1),
  spec_versions: z.array(z.number().int()).refine(arr => arr.includes(1), { message: "spec_versions must include 1" }),
  tool: exporterToolSchema,
  engines: z.record(z.string(), z.string()),
  capabilities: z.object({
    formats: z.array(z.string()),
    max_concurrency: z.number().int().min(1),
  }),
  limits: z.object({
    max_body_bytes: z.number().int().min(1024),
    max_assets: z.number().int().min(1),
    timeout_sec: z.number().int().min(5),
  }),
});

export const exporterErrorSchema = z.object({
  schema_version: z.literal(1),
  tool: exporterToolSchema.optional(),
  error: z.object({
    code: z.string().min(1),
    message: z.string().min(1),
  }),
});

export type ExporterHealthPayload = z.infer<typeof exporterHealthSchema>;
export type ExporterErrorPayload = z.infer<typeof exporterErrorSchema>;

export function filterKnownFormats(raw: readonly string[]): ExporterFormat[] {
  const seen = new Set<ExporterFormat>();
  const out: ExporterFormat[] = [];
  for (const f of raw) {
    const lower = f.toLowerCase();
    if (formatSet.has(lower) && !seen.has(lower as ExporterFormat)) {
      seen.add(lower as ExporterFormat);
      out.push(lower as ExporterFormat);
    }
  }
  return out;
}
