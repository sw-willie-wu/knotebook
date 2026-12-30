/** "No such file", "not a type the site reads", "can't read it through this note" and "formats not known yet" share one sentence, so existence and file type aren't leaked; `not_extracted` is reachable only after the permission checks. */
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { SECTION_ID_RE, partId, readSpaceItemPart, readUploadPart, type ReadPartResult } from "../../extraction/read-text.js";
import { NOTE_ID } from "../../notes/schemas.js";
import { MCP_SECTION_CHARS, MCP_TEXT_MAX, truncateCodeUnits, truncateText } from "../limits.js";
import { authorizeNoteRead, READ_RATE_LIMITED_MESSAGE } from "../note-read.js";
import { referenceIdField } from "../reference-write.js";
import { toolError, toolResult } from "../tool-result.js";
import type { McpToolCtx } from "../context.js";
import { UPLOAD_ID } from "./read-note-image.js";

export const READ_NOTE_ATTACHMENT_DESCRIPTION =
  "Read the text the site extracted from a file attached to a note, or from a library file, one part (page, slide, sheet or section) at a time. " +
  "From search_notes `files`, give `id` as `upload_id` for an `attachment` or `space_item_id` for a `library` file, `noteId`, if present, as `note_id`, " +
  "and a match's `sectionId` as `section_id`; omit `section_id` to start at the first part. " +
  `At most ${MCP_SECTION_CHARS} characters per call: while \`truncated\` is true, call again with \`offset\` set to \`nextOffset\`; then continue with \`nextSectionId\`.`;

export const readNoteAttachmentInput = {
  note_id: NOTE_ID.optional().describe("The id of the note the file is attached to or referenced by. Required with `upload_id`; not needed for a library file you can read as a member."),
  upload_id: UPLOAD_ID.optional().describe("The file's upload id; `/api/uploads/<id>` is accepted too."),
  space_item_id: referenceIdField()
    .optional()
    .describe("A library file's id, `itemId` in list_note_references and list_space_items. Give this or `upload_id`, not both."),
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
    uploadId: z.string().optional(),
    spaceItemId: z.string().optional(),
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

const FILE_NOT_FOUND_MESSAGE =
  "No extracted text with that id. The file may not exist, may not be of a type the site reads text from, or may not be one you can read through this note.";
const MEMBER_FILE_NOT_FOUND_MESSAGE =
  "No extracted text with that id. The file may not exist, may not be of a type the site reads text from, or may not be in a library you are a member of. If a note you can see references it, give that note's id as `note_id`.";
const UPLOAD_NEEDS_NOTE_MESSAGE = "`upload_id` needs `note_id`: the id of the note the file is attached to.";
export const ONE_FILE_MESSAGE = "Give either `upload_id` or `space_item_id`, not both.";
const PART_NOT_FOUND_MESSAGE = "This file has no part with that id. Omit `section_id` to start at the first part, then follow `nextSectionId`.";
const NO_PARTS_MESSAGE = "This file has no extracted parts.";
const GENERIC_REASON = "The extractor could not read this file.";
const REASONS: Record<string, string> = {
  file_missing: "The file is missing from the server's storage.",
  too_large: "The file is larger than this site can extract text from.",
  sidecar_error: "The extractor could not process this file after several tries.",
  unreadable: "The file could not be parsed.",
  encrypted: "The file is password protected.",
  limits_exceeded: "The file is over a size or structure limit.",
  timeout: "The time limit ran out before any content was extracted.",
  worker_killed: "The extractor's worker was stopped by its memory or time limit.",
};

function notExtracted(status: "pending" | "failed" | "unsupported", errorCode: string | null): CallToolResult {
  if (status === "pending") return toolError("not_extracted", "The text of this file has not been extracted yet.", { status });
  if (status === "unsupported") return toolError("not_extracted", "The extractor does not support this type of file.", { status });
  const reason = (errorCode === null ? undefined : Object.hasOwn(REASONS, errorCode) ? REASONS[errorCode] : undefined) ?? GENERIC_REASON;
  return toolError("not_extracted", "The text of this file could not be extracted.", { status, reason });
}

export interface ReadNoteAttachmentArgs {
  note_id?: string;
  upload_id?: string;
  space_item_id?: string;
  section_id?: string;
  offset?: number;
}

export async function readNoteAttachment(args: ReadNoteAttachmentArgs, ctx: McpToolCtx): Promise<CallToolResult> {
  const attachmentText = ctx.attachmentText;
  // Registered only when configured; `runTool()` turns this into `internal`.
  if (attachmentText === null) throw new Error("read_note_attachment: no extractor is configured, so the tool should not be registered");
  // Checked here rather than with a zod refine, which would not show in the published JSON schema.
  if ((args.upload_id === undefined) === (args.space_item_id === undefined)) return toolError("invalid_body", ONE_FILE_MESSAGE);
  if (args.note_id === undefined) return readOwnLibraryFile(args, ctx, attachmentText.formats());
  const access = await authorizeNoteRead(ctx, args.note_id, undefined);
  if (!access.ok) return access.error;
  const noteId = args.note_id.toLowerCase();
  const opts = args.section_id === undefined ? {} : { sectionId: args.section_id };
  const formats = attachmentText.formats();
  const r = args.upload_id !== undefined
    ? await readUploadPart(ctx.db, { userId: ctx.userId, noteId, uploadId: args.upload_id }, opts, formats)
    : await readSpaceItemPart(ctx.db, { userId: ctx.userId, itemId: args.space_item_id!, via: { noteId } }, opts, formats);
  return attachmentReadResult(r, { idKey: args.upload_id !== undefined ? "uploadId" : "spaceItemId", offset: args.offset ?? 0 });
}

/** A library file its reader doesn't need a note for. */
async function readOwnLibraryFile(args: ReadNoteAttachmentArgs, ctx: McpToolCtx, formats: readonly string[]): Promise<CallToolResult> {
  if (args.space_item_id === undefined) return toolError("invalid_body", UPLOAD_NEEDS_NOTE_MESSAGE);
  if (!ctx.limiters.contentRead.consume(ctx.userId)) return toolError("too_many_requests", READ_RATE_LIMITED_MESSAGE);
  const opts = args.section_id === undefined ? {} : { sectionId: args.section_id };
  const r = await readSpaceItemPart(ctx.db, { userId: ctx.userId, itemId: args.space_item_id, via: "member" }, opts, formats);
  return attachmentReadResult(r, { idKey: "spaceItemId", offset: args.offset ?? 0, notFoundMessage: MEMBER_FILE_NOT_FOUND_MESSAGE });
}

export function attachmentReadResult(r: ReadPartResult, o: { idKey: "uploadId" | "spaceItemId"; offset: number; notFoundMessage?: string }): CallToolResult {
  if (r.kind === "not_found") return toolError("not_found", o.notFoundMessage ?? FILE_NOT_FOUND_MESSAGE);
  if (r.kind === "not_extracted") return notExtracted(r.status, r.errorCode);
  if (r.kind === "section_not_found") return toolError("section_not_found", r.requested ? PART_NOT_FOUND_MESSAGE : NO_PARTS_MESSAGE);

  const { file, part } = r;
  const offset = o.offset;
  // `truncateCodeUnits` never splits a surrogate pair, so `nextOffset` is `offset + length actually returned`, not `+ MCP_SECTION_CHARS`.
  const page = truncateCodeUnits(part.text.slice(offset), MCP_SECTION_CHARS);
  const label = truncateText(part.label, MCP_TEXT_MAX).text;
  return toolResult({
    attachment: {
      [o.idKey]: file.id,
      name: truncateText(file.name, MCP_TEXT_MAX).text,
      mimeType: file.mime,
      status: r.status,
      parts: r.parts,
      ...(r.truncatedReason === null ? {} : { truncated: r.truncatedReason }),
    },
    part: {
      id: partId(part.kind, part.number),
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
    nextSectionId: r.nextSectionId,
  });
}
