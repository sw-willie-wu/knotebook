import { and, eq, isNull } from "drizzle-orm";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { uploadServedName, type ChatFailedReason, type ChatToolDisplay } from "@knotebook/shared";
import { notes, spaceItems, uploads } from "../../db/schema.js";
import { errorSummaryFields } from "../../lib/redact-db-error.js";
import type { McpToolCtx } from "../../mcp/context.js";
import { truncateText } from "../../mcp/limits.js";
import { INTERNAL_MESSAGE } from "../../mcp/tool-result.js";
import { listNoteReferencesTool } from "../../mcp/tools/list-note-references.js";
import { listNotes } from "../../mcp/tools/list-notes.js";
import { ONE_FILE_MESSAGE, readNoteAttachment } from "../../mcp/tools/read-note-attachment.js";
import { readNoteOutline } from "../../mcp/tools/read-note-outline.js";
import { readNoteSection } from "../../mcp/tools/read-note-section.js";
import { searchNotes } from "../../mcp/tools/search-notes.js";
import type { NotesWithin } from "../../notes/search-sql.js";
import type { ChatToolBudget, ChatToolExecutor, ChatToolOutcome } from "./loop.js";
import { readConversationFile } from "./read-conversation-file.js";
import { failedReasonFor, normalizeSectionArgs, runReadSections, throwIfStopped, toolErrorContent, type ReadSectionsArgs, type ToolErrorFields } from "./read-sections.js";
import { chatToolNames, inScope, type ChatScope } from "./scope.js";
import { OUT_OF_SCOPE_MESSAGE, refusalContent, unknownToolMessage, UPLOAD_NEEDS_NOTE_MESSAGE } from "./strings.js";
import {
  argumentsErrorMessage,
  chatToolSchemas,
  ignoredArguments,
  ignoredChars,
  projectAttachment,
  projectListNotes,
  projectOutline,
  projectReferences,
  projectSearch,
  type ChatToolLimits,
  type ChatToolName,
  type ProjectedResult,
} from "./tools.js";

type OnePageTool = Exclude<ChatToolName, "read_note_section">;
type Args = Record<string, unknown>;

const CALL: Record<OnePageTool, (args: never, ctx: McpToolCtx, within?: NotesWithin, maxChars?: number) => Promise<CallToolResult>> = {
  search_notes: searchNotes,
  list_notes: listNotes,
  read_note_outline: readNoteOutline,
  list_note_references: listNoteReferencesTool,
  read_note_attachment: readNoteAttachment,
};
const PROJECT = { search_notes: projectSearch, list_notes: projectListNotes, read_note_outline: projectOutline, list_note_references: projectReferences, read_note_attachment: projectAttachment } satisfies Record<OnePageTool, (s: never, args: never, max: number, ignored: readonly string[]) => ProjectedResult>;

/**
 * `conversationId` must be a conversation of `ctx.userId`, checked by the caller: reading a file of its references doesn't compare user_id.
 * `scope` null means all notes; required, so a caller can't leave the limit out by accident.
 */
export interface ChatExecutorOpts { ctx: McpToolCtx; limits: ChatToolLimits; hasExtractor: boolean; conversationId: string; scope: ChatScope | null }

const failed = (reason: ChatFailedReason): ChatToolDisplay => ({ kind: "failed", reason });
const refused = (code: ChatFailedReason, message: string): ChatToolOutcome => ({ kind: "refused", content: refusalContent(code, message), display: failed(code) });

export function createChatToolExecutor(o: ChatExecutorOpts): ChatToolExecutor {
  const schemas = chatToolSchemas(o.limits);
  const names = new Set<string>(chatToolNames(o));
  return {
    has: name => names.has(name),
    async run(name, args, budget, signal) {
      if (!names.has(name)) return refused("unknown_tool", unknownToolMessage(name));
      const tool = name as ChatToolName;
      const schema = schemas[tool];
      const normalized = tool === "read_note_section" ? normalizeSectionArgs(args) : { args };
      if ("message" in normalized) return refused("invalid_arguments", normalized.message);
      const parsed = schema.safeParse(normalized.args);
      if (!parsed.success) return refused("invalid_arguments", argumentsErrorMessage(parsed.error));
      if (tool === "read_note_attachment") {
        const a = parsed.data as Args;
        if ((a.upload_id === undefined) === (a.space_item_id === undefined)) return refused("invalid_arguments", ONE_FILE_MESSAGE);
        if (a.upload_id !== undefined && a.note_id === undefined) return refused("invalid_arguments", UPLOAD_NEEDS_NOTE_MESSAGE);
      }
      const ignored = ignoredArguments(schema, normalized.args);
      let sectionReads = 0;
      try {
        // Enforces the limit whatever the model was told; search and list pass here and get the ids to stay within from withinOf. Before any tool function, so a refusal costs no read.
        if (o.scope !== null && !(await inScope(o.ctx.db, tool, parsed.data as Args, o.scope))) return refused("out_of_scope", OUT_OF_SCOPE_MESSAGE);
        if (tool === "read_note_section") return await readSectionsCall(o.ctx, parsed.data as ReadSectionsArgs, budget, o.limits.listChars, ignored, signal, () => (sectionReads += 1));
        return await onePageCall(o, tool, fillLimit(tool, parsed.data as Args, o.limits), budget, ignored, signal);
      } catch (err) {
        // A stop has to reach the loop as a throw: returned as a refusal, it would count as an ordinary tool result.
        if (signal.aborted) throw err;
        o.ctx.log.warn({ tool, ...errorSummaryFields(err) }, "AI chat tool threw");
        // Sections read before the throw were charged to the person's read limit, so the question counts them too.
        return { ...refused("internal", INTERNAL_MESSAGE), ...(sectionReads > 1 ? { calls: sectionReads } : {}) };
      }
    },
  };
}

function fillLimit(tool: OnePageTool, data: Args, l: ChatToolLimits): Args {
  if (tool === "search_notes") return { ...data, limit: data.limit ?? l.searchLimit };
  if (tool === "list_notes") return { ...data, limit: data.limit ?? l.listNotesLimit };
  return data;
}

const withinOf = (scope: ChatScope | null): NotesWithin | undefined => (scope === null ? undefined : { noteIds: [...scope.noteIds], itemIds: [...scope.itemIds] });

const listMax = (tool: OnePageTool, chars: number, listChars: number) => (tool === "read_note_attachment" ? chars : Math.min(listChars, chars));

async function onePageCall(o: ChatExecutorOpts, tool: OnePageTool, filled: Args, budget: ChatToolBudget, ignored: readonly string[], signal: AbortSignal): Promise<ChatToolOutcome> {
  throwIfStopped(signal);
  const max = listMax(tool, budget.chars, o.limits.listChars);
  // Each call goes through the MCP tool function, or readConversationFile for a file of the conversation's references; both authorize as ctx.userId themselves, and nothing is cached between calls.
  const result = tool === "read_note_attachment" && filled.note_id === undefined
    ? await readConversationFile(o.ctx, o.conversationId, filled as { space_item_id: string })
    : await CALL[tool](filled as never, o.ctx, withinOf(o.scope), max - ignoredChars(ignored));
  if (result.isError) return refusedFromToolError(o.ctx, filled, result, signal);
  const structured = result.structuredContent as Args;
  const projected = PROJECT[tool](structured as never, filled as never, max, ignored);
  if (projected === "budget_exhausted") return { kind: "budget_exhausted" };
  const display = await displayFor(o.ctx, tool, filled, structured, projected.content, signal);
  // Sources are notes only, and a file read from the conversation's references came through none.
  const fileId = (filled.upload_id ?? filled.space_item_id) as string | undefined;
  return { kind: "ok", content: projected.content, display, ...(fileId === undefined ? {} : { fileId }), ...(tool === "search_notes" || tool === "list_notes" || filled.note_id === undefined ? {} : { sourceNoteId: filled.note_id as string }) };
}

async function readSectionsCall(ctx: McpToolCtx, args: ReadSectionsArgs, budget: ChatToolBudget, listChars: number, ignored: readonly string[], signal: AbortSignal, onRead: () => void): Promise<ChatToolOutcome> {
  const out = await runReadSections(args, a => {
    onRead();
    return readNoteSection(a, ctx);
  }, budget, listChars, ignored, signal);
  if (out.kind === "budget_exhausted") return out;
  if (out.kind === "refused") return { kind: "refused", content: out.content, display: failed(out.reason), calls: out.calls };
  throwIfStopped(signal);
  const title = await titleOf(ctx, args.note_id);
  const display: ChatToolDisplay = new Set(args.section_ids).size === 1 ? { kind: "section", noteId: args.note_id, title } : { kind: "sections", noteId: args.note_id, title, count: out.count };
  return { kind: "ok", content: out.content, display, sourceNoteId: args.note_id, calls: out.calls };
}

async function refusedFromToolError(ctx: McpToolCtx, filled: Args, result: CallToolResult, signal: AbortSignal): Promise<ChatToolOutcome> {
  const e = result.structuredContent as unknown as ToolErrorFields & { status?: "pending" | "unsupported" | "failed" };
  const content = toolErrorContent(e);
  if (e.code !== "not_extracted") return { kind: "refused", content, display: failed(failedReasonFor(e.code)) };
  const noteId = filled.note_id as string | undefined;
  const reason = e.status ? { reason: e.status } : {};
  throwIfStopped(signal);
  const title = noteId === undefined ? null : await titleOf(ctx, noteId);
  throwIfStopped(signal);
  if (filled.upload_id !== undefined) {
    const fileName = await fileNameOf(ctx, filled.upload_id as string);
    return { kind: "refused", content, fileId: filled.upload_id as string, display: { kind: "attachment", noteId: noteId!, title: title!, fileName, readable: false, ...reason } };
  }
  const fileName = await itemFileNameOf(ctx, filled.space_item_id as string);
  return { kind: "refused", content, fileId: filled.space_item_id as string, display: { kind: "reference_file", noteId: noteId ?? null, title, fileName, readable: false, ...reason } };
}

async function displayFor(ctx: McpToolCtx, tool: OnePageTool, filled: Args, structured: Args, content: string, signal: AbortSignal): Promise<ChatToolDisplay> {
  const sent = JSON.parse(content) as Args;
  if (tool === "search_notes") return { kind: "search", query: truncateText(filled.query as string).text, count: (sent.notes as unknown[]).length };
  if (tool === "list_notes") return { kind: "list", count: (sent.notes as unknown[]).length };
  const fileName = () => (structured.attachment as { name: string }).name;
  if (tool === "read_note_attachment" && filled.note_id === undefined) return { kind: "reference_file", noteId: null, title: null, fileName: fileName(), readable: true };
  const noteId = filled.note_id as string;
  throwIfStopped(signal);
  const title = await titleOf(ctx, noteId);
  if (tool === "read_note_outline") return { kind: "outline", noteId, title };
  if (tool === "read_note_attachment") return filled.upload_id !== undefined ? { kind: "attachment", noteId, title, fileName: fileName(), readable: true } : { kind: "reference_file", noteId, title, fileName: fileName(), readable: true };
  const refs = sent.references as Array<{ kind: string; accessible: boolean }>;
  const accessible = (kind: string) => refs.filter(r => r.accessible && r.kind === kind).length;
  return { kind: "references", noteId, title, notes: accessible("note"), files: accessible("file"), links: accessible("link"), inaccessible: refs.filter(r => !r.accessible).length, more: sent.nextOffset !== null };
}

// The tool has already authorized this note for the user.
async function titleOf(ctx: McpToolCtx, noteId: string): Promise<string> {
  const [row] = await ctx.db.select({ title: notes.title }).from(notes).where(and(eq(notes.id, noteId), isNull(notes.deletedAt)));
  return truncateText(row?.title ?? "").text;
}

// Same name the tool gives a readable file, so the step row reads the same either way.
async function fileNameOf(ctx: McpToolCtx, uploadId: string): Promise<string> {
  const [row] = await ctx.db.select({ fileName: uploads.fileName, mime: uploads.mime }).from(uploads).where(eq(uploads.id, uploadId));
  return row ? truncateText(uploadServedName(row.fileName, row.mime, uploadId)).text : "";
}

// Reached only on `not_extracted`, after the tool's checks have passed.
async function itemFileNameOf(ctx: McpToolCtx, itemId: string): Promise<string> {
  const [row] = await ctx.db.select({ fileName: spaceItems.fileName, mime: spaceItems.mime }).from(spaceItems).where(eq(spaceItems.id, itemId));
  return row ? truncateText(uploadServedName(row.fileName, row.mime ?? "", itemId)).text : "";
}
