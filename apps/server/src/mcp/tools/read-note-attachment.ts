/** "No such upload", "not a type the site reads", "can't read its note" and "formats not known yet" share one sentence, so existence and file type aren't leaked; `not_extracted` is reachable only after both permission checks. */
import { and, asc, eq, gt, sql } from "drizzle-orm";
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { uploadServedName } from "@knotebook/shared";
import { attachmentExtractions, attachmentSegments, uploads } from "../../db/schema.js";
import { mimeInScope } from "../../extraction/candidates.js";
import { NOTE_ID } from "../../notes/schemas.js";
import { resolveRole } from "../../notes/service.js";
import { MCP_SECTION_CHARS, MCP_TEXT_MAX, truncateCodeUnits, truncateText } from "../limits.js";
import { authorizeNoteRead } from "../note-read.js";
import { toolError, toolResult } from "../tool-result.js";
import type { McpToolCtx } from "../context.js";
import { UPLOAD_ID } from "./read-note-image.js";

export const READ_NOTE_ATTACHMENT_DESCRIPTION =
  "Read the text the site extracted from a file attached to a note, one part (page, slide, sheet or section) at a time. " +
  "Take `upload_id` from `attachment.uploadId` of a search_notes match, and `section_id` from that match's `sectionId`; omit `section_id` to start at the first part. " +
  `At most ${MCP_SECTION_CHARS} characters per call: while \`truncated\` is true, call again with \`offset\` set to \`nextOffset\`; then continue with \`nextSectionId\`.`;

const SECTION_ID_RE = /^(p|s|sh|sec)([1-9][0-9]{0,5})$/;
const KIND_BY_PREFIX = { p: "page", s: "slide", sh: "sheet", sec: "section" } as const;
const PREFIX_BY_KIND = { page: "p", slide: "s", sheet: "sh", section: "sec" } as const;
type Kind = keyof typeof PREFIX_BY_KIND;

export const readNoteAttachmentInput = {
  note_id: NOTE_ID.describe("The note's id, as returned by list_notes or search_notes."),
  upload_id: UPLOAD_ID.describe("The file's upload id; `/api/uploads/<id>` is accepted too."),
  section_id: z
    .string()
    .regex(SECTION_ID_RE)
    .optional()
    .describe("The part's id: `p<n>` for a page, `s<n>` for a slide, `sh<n>` for a sheet, `sec<n>` for a section. Omit it to start at the first part."),
  offset: z
    .number()
    .int()
    .min(0)
    .optional()
    .describe("Where to resume in the part, counted in characters. Use `nextOffset` from the previous call; omit it to start at the beginning."),
};

export const readNoteAttachmentOutput = {
  attachment: z.object({
    uploadId: z.string(),
    name: z.string(),
    mimeType: z.string(),
    status: z.enum(["done", "partial"]),
    parts: z.number().int(),
    truncated: z
      .enum(["max_pages", "max_chars", "max_segments", "time"])
      .optional()
      .describe("Present when the extractor stopped before the end of the file; the value names the limit it reached."),
  }),
  part: z.object({
    id: z.string(),
    kind: z.enum(["page", "slide", "sheet", "section"]),
    number: z.number().int(),
    label: z.string().optional(),
    format: z.enum(["text", "markdown"]),
    source: z.string().describe("Where the text came from: `text_layer`, `ocr` or `none`."),
    machineRecognized: z.literal(true).optional().describe("Recognised by OCR from a scanned page; it may contain errors."),
    notRecognized: z.literal(true).optional().describe("This page has no text layer and was not recognised; `text` is empty."),
    text: z.string().max(MCP_SECTION_CHARS),
  }),
  truncated: z.boolean().describe("True when this call's text stopped short of the end of the part."),
  nextOffset: z.number().nullable().describe("Pass this back as `offset`; `null` means you have read the whole part."),
  nextSectionId: z
    .string()
    .nullable()
    .describe("The next part's id. While `truncated` is true, read the rest of this part with `nextOffset` first."),
};

const UPLOAD_NOT_FOUND_MESSAGE =
  "No attachment text with that id. The file may not exist, may not be of a type the site reads text from, or may belong to a note you can't read.";
const PART_NOT_FOUND_MESSAGE = "This file has no part with that id. Omit `section_id` to start at the first part, then follow `nextSectionId`.";
const NO_PARTS_MESSAGE = "This file has no extracted parts.";
const GENERIC_REASON = "The extractor could not read this file.";
const REASONS: Record<string, string> = {
  file_missing: "The file is missing from the server's storage.",
  too_large: "The file is larger than the site's limit for text extraction.",
  sidecar_error: "The extractor could not process this file after several tries.",
  unreadable: "The file could not be parsed.",
  encrypted: "The file is password protected.",
  limits_exceeded: "The file is over a size or structure limit.",
  timeout: "The time limit ran out before any content was extracted.",
  worker_killed: "The extractor's worker was stopped by its memory or time limit.",
};

const notFound = () => toolError("not_found", UPLOAD_NOT_FOUND_MESSAGE);

function notExtracted(status: "pending" | "failed" | "unsupported", errorCode: string | null): CallToolResult {
  if (status === "pending") return toolError("not_extracted", "The text of this file has not been extracted yet.", { status });
  if (status === "unsupported") return toolError("not_extracted", "The extractor does not support this type of file.", { status });
  const reason = (errorCode === null ? undefined : Object.hasOwn(REASONS, errorCode) ? REASONS[errorCode] : undefined) ?? GENERIC_REASON;
  return toolError("not_extracted", "The text of this file could not be extracted.", { status, reason });
}

export interface ReadNoteAttachmentArgs {
  note_id: string;
  upload_id: string;
  section_id?: string;
  offset?: number;
}

export async function readNoteAttachment(args: ReadNoteAttachmentArgs, ctx: McpToolCtx): Promise<CallToolResult> {
  const attachmentText = ctx.attachmentText;
  // Registered only when configured; `runTool()` turns this into `internal`.
  if (attachmentText === null) throw new Error("read_note_attachment: no extractor is configured, so the tool should not be registered");
  const access = await authorizeNoteRead(ctx, args.note_id, undefined);
  if (!access.ok) return access.error;
  const noteId = args.note_id.toLowerCase();

  const [upload] = await ctx.db
    .select({ id: uploads.id, noteId: uploads.noteId, mime: uploads.mime, fileName: uploads.fileName })
    .from(uploads)
    .where(eq(uploads.id, args.upload_id));
  if (!upload) return notFound();
  // An upload of another note also needs read access to that note, and is judged before anything about its extraction.
  if (upload.noteId !== noteId && (await resolveRole(ctx.db, ctx.userId, upload.noteId)) === "none") return notFound();

  const [extraction] = await ctx.db
    .select({ status: attachmentExtractions.status, errorCode: attachmentExtractions.errorCode, truncatedReason: attachmentExtractions.truncatedReason })
    .from(attachmentExtractions)
    .where(eq(attachmentExtractions.uploadId, upload.id));
  if (!extraction) {
    if (!mimeInScope(upload.mime, attachmentText.formats())) return notFound();
    return notExtracted("pending", null);
  }
  if (extraction.status === "pending" || extraction.status === "unsupported") return notExtracted(extraction.status, null);
  if (extraction.status === "failed") return notExtracted("failed", extraction.errorCode);

  const wanted = args.section_id === undefined ? null : SECTION_ID_RE.exec(args.section_id);
  const partWhere = wanted
    ? and(
        eq(attachmentSegments.uploadId, upload.id),
        eq(attachmentSegments.kind, KIND_BY_PREFIX[wanted[1] as keyof typeof KIND_BY_PREFIX]),
        eq(attachmentSegments.number, Number(wanted[2]))
      )
    : eq(attachmentSegments.uploadId, upload.id);
  const [part] = await ctx.db
    .select({
      ord: attachmentSegments.ord,
      kind: attachmentSegments.kind,
      number: attachmentSegments.number,
      label: attachmentSegments.label,
      format: attachmentSegments.format,
      source: attachmentSegments.source,
      text: attachmentSegments.text,
    })
    .from(attachmentSegments)
    .where(partWhere)
    .orderBy(asc(attachmentSegments.ord))
    .limit(1);
  if (!part) return toolError("section_not_found", args.section_id === undefined ? NO_PARTS_MESSAGE : PART_NOT_FOUND_MESSAGE);

  const [counted] = await ctx.db
    .select({ n: sql<number>`count(*)::int` })
    .from(attachmentSegments)
    .where(eq(attachmentSegments.uploadId, upload.id));
  const [next] = await ctx.db
    .select({ kind: attachmentSegments.kind, number: attachmentSegments.number })
    .from(attachmentSegments)
    .where(and(eq(attachmentSegments.uploadId, upload.id), gt(attachmentSegments.ord, part.ord)))
    .orderBy(asc(attachmentSegments.ord))
    .limit(1);

  const offset = args.offset ?? 0;
  // `truncateCodeUnits` never splits a surrogate pair, so `nextOffset` is `offset + length actually returned`, not `+ MCP_SECTION_CHARS`.
  const page = truncateCodeUnits(part.text.slice(offset), MCP_SECTION_CHARS);
  const label = truncateText(part.label, MCP_TEXT_MAX).text;
  return toolResult({
    attachment: {
      uploadId: upload.id,
      name: truncateText(uploadServedName(upload.fileName, upload.mime, upload.id), MCP_TEXT_MAX).text,
      mimeType: upload.mime,
      status: extraction.status,
      parts: counted?.n ?? 0,
      ...(extraction.truncatedReason === null ? {} : { truncated: extraction.truncatedReason }),
    },
    part: {
      id: `${PREFIX_BY_KIND[part.kind as Kind]}${part.number}`,
      kind: part.kind,
      number: part.number,
      ...(label === "" ? {} : { label }),
      format: part.format,
      source: part.source,
      ...(part.source === "ocr" ? { machineRecognized: true } : {}),
      ...(part.source === "none" ? { notRecognized: true } : {}),
      text: page.text,
    },
    truncated: page.truncated,
    nextOffset: page.truncated ? offset + page.text.length : null,
    nextSectionId: next === undefined ? null : `${PREFIX_BY_KIND[next.kind as Kind]}${next.number}`,
  });
}
