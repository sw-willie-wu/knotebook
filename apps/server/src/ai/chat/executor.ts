import { setTimeout as sleep } from "node:timers/promises";
import { and, eq, isNull } from "drizzle-orm";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { fitSearchQuery, parseSearchQuery, SEARCH_GROUP_KINDS, uploadServedName, type ChatFailedReason, type ChatToolDisplay, type SearchGroupKind } from "@knotebook/shared";
import { notes, spaceItems, uploads } from "../../db/schema.js";
import { errorSummaryFields } from "../../lib/redact-db-error.js";
import type { McpToolCtx } from "../../mcp/context.js";
import { MCP_SECTION_CHARS, truncateText } from "../../mcp/limits.js";
import { INTERNAL_MESSAGE, toolError } from "../../mcp/tool-result.js";
import { listNoteReferencesTool } from "../../mcp/tools/list-note-references.js";
import { listNotes } from "../../mcp/tools/list-notes.js";
import { ONE_FILE_MESSAGE, readNoteAttachment } from "../../mcp/tools/read-note-attachment.js";
import { readNoteOutline } from "../../mcp/tools/read-note-outline.js";
import { readNoteSection } from "../../mcp/tools/read-note-section.js";
import { searchedKinds, searchNotes } from "../../mcp/tools/search-notes.js";
import type { NotesWithin } from "../../notes/search-groups-sql.js";
import { filePartRead, type FileRead } from "./file-reads.js";
import { createFoundFiles } from "./found-files.js";
import type { ChatToolBudget, ChatToolExecutor, ChatToolOutcome } from "./loop.js";
import type { ReadFingerprints } from "./read-fingerprints.js";
import { readConversationFile } from "./read-conversation-file.js";
import { failedReasonFor, normalizePartArgs, normalizeSectionArgs, runReadFileParts, runReadSections, throwIfStopped, toolErrorContent, type ReadSectionsArgs, type ToolErrorFields } from "./read-sections.js";
import { chatToolNames, inScope, listedKinds, misplacedFile, type ChatScope } from "./scope.js";
import { listedFileMessage, outOfScopeMessage, refusalContent, unfinishedSearchMessage, unknownToolMessage, UPLOAD_NEEDS_NOTE_MESSAGE, wordsNotUsedMessage } from "./strings.js";
import type { AskedParts } from "./unfinished-reads.js";
import { createUnfinishedSearches, type UnfinishedSearches } from "./unfinished-searches.js";
import {
  argumentsErrorMessage,
  chatToolSchemas,
  fieldChars,
  ignoredArguments,
  ignoredChars,
  projectAttachment,
  projectListNotes,
  projectOutline,
  projectReferences,
  projectSearch,
  type AttachmentStructured,
  type ChatToolLimits,
  type ChatToolName,
  type ProjectedResult,
  type SearchStructured,
} from "./tools.js";

type OnePageTool = Exclude<ChatToolName, "read_note_section">;
type Args = Record<string, unknown>;

const CALL: Record<OnePageTool, (args: never, ctx: McpToolCtx, within?: NotesWithin, maxChars?: number, signal?: AbortSignal) => Promise<CallToolResult>> = {
  search_notes: searchNotes,
  list_notes: listNotes,
  read_note_outline: readNoteOutline,
  list_note_references: listNoteReferencesTool,
  read_note_attachment: readNoteAttachment,
};
const PROJECT = { search_notes: projectSearch, list_notes: projectListNotes, read_note_outline: projectOutline, list_note_references: projectReferences, read_note_attachment: projectAttachment } satisfies Record<OnePageTool, (s: never, args: never, max: number, ignored: readonly string[], searchLimit: number, stopSearching: boolean) => ProjectedResult>;

/**
 * `conversationId` must be a conversation of `ctx.userId`, checked by the caller: reading a file of its references doesn't compare user_id.
 * `scope` null means all notes; required, so a caller can't leave the limit out by accident.
 * `readFingerprints`: filled with the sections read to their end; the results never hold them.
 * `itemIds`: the library files of the conversation's references, limited or not; lower-case.
 * `searches`: told of every search whose result is sent, and of every one that failed on the server's side; without it, the executor keeps its own.
 */
export interface ChatExecutorOpts { ctx: McpToolCtx; limits: ChatToolLimits; hasExtractor: boolean; conversationId: string; scope: ChatScope | null; itemIds: ReadonlySet<string>; readFingerprints?: ReadFingerprints; searches?: UnfinishedSearches }
/** What this question's searches found and left unfinished. */
interface Searched { files: ReturnType<typeof createFoundFiles>; searches: UnfinishedSearches }

// The web app reads against the same limit, so a question that reads a long file leaves this much of it.
const READS_LEFT_SHARE = 0.25;
const READS_WAIT_MS = 1_000;

const hasReadsLeft = ({ limiters: { contentRead }, userId }: McpToolCtx): boolean => contentRead.remaining(userId) > contentRead.currentLimit() * READS_LEFT_SHARE;

/** Waits for the person's next window of reads. False when the time for reading runs out first. */
async function readsLeft(ctx: McpToolCtx, budget: ChatToolBudget, signal: AbortSignal): Promise<boolean> {
  while (!hasReadsLeft(ctx)) {
    if (budget.timeUp?.()) return false;
    const from = performance.now();
    await sleep(Math.min(READS_WAIT_MS, Math.max(1, ctx.limiters.contentRead.retryAfterMs(ctx.userId))), undefined, { signal });
    budget.waited?.(performance.now() - from);
  }
  return true;
}

const failed = (reason: ChatFailedReason): ChatToolDisplay => ({ kind: "failed", reason });
const refused = (code: ChatFailedReason, message: string): ChatToolOutcome => ({ kind: "refused", content: refusalContent(code, message), display: failed(code) });

function heldBack(tool: ChatToolName, args: Args, partIds?: readonly string[]): ChatToolOutcome {
  if (tool === "read_note_section") return { kind: "held_back", asked: { of: (args.note_id as string).toLowerCase(), read: [], notSent: args.section_ids as string[] } };
  if (tool !== "read_note_attachment") return { kind: "held_back" };
  const { section_id: one } = args as { section_id?: string };
  return { kind: "held_back", asked: { of: ((args.upload_id ?? args.space_item_id) as string).toLowerCase(), read: [], notSent: partIds ?? (one === undefined ? [] : [one]) } };
}

export function createChatToolExecutor(o: ChatExecutorOpts): ChatToolExecutor {
  const schemas = chatToolSchemas(o.limits, o);
  const names = new Set<string>(chatToolNames(o));
  const searched: Searched = { files: createFoundFiles(), searches: o.searches ?? createUnfinishedSearches() };
  return {
    has: name => names.has(name),
    async run(name, given, budget, signal) {
      if (!names.has(name)) return refused("unknown_tool", unknownToolMessage(name));
      const tool = name as ChatToolName;
      const args = tool === "read_note_attachment" ? searched.files.corrected(given, o.itemIds) : withinLimit(tool, given, o.limits);
      const misplaced = o.hasExtractor ? misplacedFile(tool, args, o.itemIds, o.scope) : null;
      if (misplaced !== null) return refused("invalid_arguments", listedFileMessage(misplaced));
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
      const file = tool === "read_note_attachment" ? normalizePartArgs(parsed.data as Args) : { args: parsed.data as Args };
      if ("message" in file) return refused("invalid_arguments", file.message);
      let sectionReads = 0;
      try {
        // Enforces the limit whatever the model was told; search and list pass here and get the ids to stay within from withinOf. Before any tool function, so a refusal costs no read.
        if (o.scope !== null && !(await inScope(o.ctx.db, tool, parsed.data as Args, o.scope))) return refused("out_of_scope", outOfScopeMessage(listedKinds(o.scope, o.hasExtractor)));
        // Less than a full page is left. Before the wait, and before a read is charged for text that isn't sent.
        if (budget.stepChars !== undefined && budget.stepChars < MCP_SECTION_CHARS) return heldBack(tool, file.args, file.partIds);
        // Only reads whose number isn't limited can use up the person's allowance on their own.
        if (budget.calls === Infinity && !(await readsLeft(o.ctx, budget, signal))) return { kind: "budget_exhausted", cut: "time" };
        if (tool === "read_note_section") return await readSectionsCall(o, parsed.data as ReadSectionsArgs, budget, ignored, signal, () => (sectionReads += 1));
        if (file.partIds !== undefined) return await readFilePartsCall(o, file.args, file.partIds, budget, ignored, signal, () => (sectionReads += 1));
        return await onePageCall(o, searched, tool, fillLimit(tool, file.args, o.limits), budget, ignored, signal);
      } catch (err) {
        // A stop has to reach the loop as a throw: returned as a refusal, it would count as an ordinary tool result.
        if (signal.aborted) throw err;
        o.ctx.log.warn({ tool, ...errorSummaryFields(err) }, "AI chat tool threw");
        // Sections read before the throw were charged to the person's read limit, so the question counts them too.
        const message = tool === "search_notes" ? searchNotRun(o, searched, parsed.data as Args, INTERNAL_MESSAGE) : INTERNAL_MESSAGE;
        return { ...refused("internal", message), ...(sectionReads > 1 ? { calls: sectionReads } : {}) };
      }
    },
  };
}

/** Asking for more than one call gives isn't refused: the call gets the most it can. */
function withinLimit(tool: ChatToolName, args: unknown, l: ChatToolLimits): unknown {
  const max = tool === "search_notes" ? l.searchLimit : tool === "list_notes" ? l.listNotesLimit : null;
  if (max === null || args === null || typeof args !== "object" || Array.isArray(args)) return args;
  const { limit } = args as Args;
  return typeof limit === "number" && limit > max ? { ...args, limit: max } : args;
}

function fillLimit(tool: OnePageTool, data: Args, l: ChatToolLimits): Args {
  if (tool === "search_notes") return { ...data, limit: data.limit ?? l.searchLimit };
  if (tool === "list_notes") return { ...data, limit: data.limit ?? l.listNotesLimit };
  return data;
}

const withinOf = (scope: ChatScope | null): NotesWithin | undefined => (scope === null ? undefined : { noteIds: [...scope.noteIds], itemIds: [...scope.itemIds] });

const listMax = (tool: OnePageTool, chars: number, listChars: number) => (tool === "read_note_attachment" ? chars : Math.min(listChars, chars));

/** Counts a search that the person's search limit, a busy server or an error kept from running as one that finished nothing. Returns what the model is told of it. */
function searchNotRun(o: ChatExecutorOpts, { files, searches }: Searched, args: Args, message: string): string {
  const { file_id: fileId, cursor } = args as { file_id?: string; cursor?: string };
  const query = fitSearchQuery(args.query as string)?.query ?? (args.query as string);
  const parsed = parseSearchQuery(query);
  if (!parsed.ok) return message;
  const source = fileId === undefined ? undefined : (files.sourceOf(fileId) ?? (o.itemIds.has(fileId.toLowerCase()) ? "library" : undefined));
  const kinds = searchedKinds(parsed.query, withinOf(o.scope));
  const unfinished = fileId === undefined ? kinds : source !== undefined ? [source] : kinds.filter(kind => kind !== "note");
  if (unfinished.length === 0) return message;
  const again = searches.times() > 0;
  searches.add({ query, fileId, cursor, finished: [], unfinished });
  return unfinishedSearchMessage(message, again);
}

async function onePageCall(o: ChatExecutorOpts, searched: Searched, tool: OnePageTool, asked: Args, budget: ChatToolBudget, ignored: readonly string[], signal: AbortSignal): Promise<ChatToolOutcome> {
  throwIfStopped(signal);
  const { files, searches } = searched;
  const stepChars = budget.stepChars ?? Infinity;
  const max = Math.min(listMax(tool, budget.chars, o.limits.listChars), stepChars);
  const fitted = tool === "search_notes" ? fitSearchQuery(asked.query as string) : null;
  const filled = fitted === null ? asked : { ...asked, query: fitted.query };
  const notUsed = fitted === null || fitted.dropped.length === 0 ? {} : { wordsNotUsed: wordsNotUsedMessage(fitted.dropped) };
  // Each call goes through the MCP tool function, or readConversationFile for a file of the conversation's references; both authorize as ctx.userId themselves, and nothing is cached between calls.
  const result = tool === "read_note_attachment"
    ? await readFilePart(o, filled)
    : await CALL[tool](filled as never, o.ctx, withinOf(o.scope), max - ignoredChars(ignored) - fieldChars(notUsed), signal);
  const error = result.isError ? (result.structuredContent as unknown as ToolErrorFields) : null;
  if (tool === "search_notes" && error?.code === "too_many_requests") return refused(error.code, searchNotRun(o, searched, filled, error.message));
  if (result.isError) return refusedFromToolError(o.ctx, filled, result, signal);
  const structured: Args = { ...result.structuredContent, ...notUsed };
  // Before this search is counted below: only from the second unfinished one on is the model told to stop.
  const stopSearching = structured.incomplete !== undefined && searches.times() > 0;
  if (structured.incomplete !== undefined) structured.message = unfinishedSearchMessage(structured.message as string, stopSearching);
  const projected = PROJECT[tool](structured as never, filled as never, max, ignored, o.limits.searchLimit, stopSearching);
  const searchDone = (finished: readonly SearchGroupKind[]) =>
    searches.add({ query: filled.query as string, fileId: filled.file_id as string | undefined, cursor: filled.cursor as string | undefined, finished, unfinished: (structured as unknown as SearchStructured).incomplete ?? [] });
  // The model never sees what this search did finish, so it settles nothing.
  if (tool === "search_notes" && projected === "budget_exhausted") searchDone([]);
  if (projected === "budget_exhausted") return max === stepChars && stepChars < budget.chars ? heldBack(tool, filled) : { kind: "budget_exhausted" };
  if (tool === "search_notes") {
    const s = structured as unknown as SearchStructured;
    files.add(s.files);
    searchDone(filled.file_id === undefined ? SEARCH_GROUP_KINDS.filter(kind => s.totals?.[kind] !== undefined) : s.files.map(f => f.source));
    return { kind: "ok", content: projected.content, ...searchOutcome(filled, s) };
  }
  const display = await displayFor(o.ctx, tool, filled, structured, projected.content, signal);
  if (tool === "read_note_attachment") return { kind: "ok", content: projected.content, display, ...fileOutcome(filled, [structured as unknown as AttachmentStructured], (filled.offset as number | undefined) ?? 0) };
  return { kind: "ok", content: projected.content, display, ...(tool === "list_notes" ? {} : { sourceNoteId: filled.note_id as string }) };
}

/** Counted before the result was cut to fit. */
function searchOutcome(args: Args, s: SearchStructured): { display: ChatToolDisplay; fileId?: string } {
  const query = truncateText(args.query as string).text;
  const [file] = s.files;
  if (args.file_id !== undefined && file !== undefined) {
    return { fileId: file.id, display: { kind: "search_file", fileName: file.name, query, count: file.matches?.length ?? 0, noteId: file.noteId ?? null, source: file.source } };
  }
  const unfinished = s.incomplete ?? [];
  const listed = { note: s.notes.length, attachment: s.files.filter(f => f.source === "attachment").length, library: s.files.filter(f => f.source === "library").length };
  const found = (kind: SearchGroupKind) => (unfinished.includes(kind) ? listed[kind] : s.totals?.[kind]);
  const [count, attachments, library] = [found("note"), found("attachment"), found("library")];
  return {
    display: {
      kind: "search",
      query,
      ...(count === undefined ? {} : { count }),
      ...(attachments === undefined ? {} : { attachments }),
      ...(library === undefined ? {} : { library }),
      ...(unfinished.length === 0 ? {} : { incomplete: [...unfinished] }),
    },
  };
}

async function readFilePart(o: ChatExecutorOpts, args: Args): Promise<CallToolResult> {
  const itemId = (args.space_item_id as string | undefined)?.toLowerCase();
  if (args.note_id === undefined && o.itemIds.has(itemId!)) return readConversationFile(o.ctx, o.conversationId, args as { space_item_id: string });
  const result = await CALL.read_note_attachment(args as never, o.ctx);
  // The note doesn't reference the file, but the conversation does.
  return result.isError && itemId !== undefined && o.itemIds.has(itemId) && (result.structuredContent as { code?: string }).code === "not_found" ? toolError("not_found", listedFileMessage(itemId)) : result;
}

/** `results`: one or more parts of the same file. */
function fileOutcome(args: Args, results: readonly AttachmentStructured[], offset: number, notSent: readonly string[] = []): { fileId: string; fileRead: FileRead; asked: AskedParts; sourceNoteId?: string } {
  const { parts, status } = results[0]!.attachment;
  const fileId = (args.upload_id ?? args.space_item_id) as string;
  const read = results.map(r => filePartRead(r.part, offset, r.truncated));
  return {
    fileId,
    fileRead: { parts, cut: status === "partial", read },
    asked: { of: fileId.toLowerCase(), parts, read, notSent },
    // Sources are notes only, and a file read from the conversation's references came through none.
    ...(args.note_id === undefined ? {} : { sourceNoteId: args.note_id as string }),
  };
}

async function readFilePartsCall(o: ChatExecutorOpts, args: Args, partIds: readonly string[], budget: ChatToolBudget, ignored: readonly string[], signal: AbortSignal, onRead: () => void): Promise<ChatToolOutcome> {
  const out = await runReadFileParts(partIds, id => {
    onRead();
    return readFilePart(o, { ...args, section_id: id });
  }, budget, ignored, signal, () => hasReadsLeft(o.ctx));
  if (out.kind === "budget_exhausted") return out;
  if (out.kind === "held_back") return heldBack("read_note_attachment", args, partIds);
  if (out.kind === "refused") {
    const refusal = out.error === undefined ? { kind: "refused" as const, content: out.content, display: failed(out.reason) } : await refusedFromToolError(o.ctx, args, out.error, signal);
    return { ...refusal, calls: out.calls };
  }
  const display = await displayFor(o.ctx, "read_note_attachment", args, out.read[0] as unknown as Args, out.content, signal);
  return { kind: "ok", content: out.content, display, ...fileOutcome(args, out.read, 0, out.notSent), calls: out.calls, ...(out.cut === undefined ? {} : { cut: out.cut }) };
}

async function readSectionsCall({ ctx, limits, readFingerprints }: ChatExecutorOpts, args: ReadSectionsArgs, budget: ChatToolBudget, ignored: readonly string[], signal: AbortSignal, onRead: () => void): Promise<ChatToolOutcome> {
  const fingerprints = new Map<string, string>();
  const out = await runReadSections(args, a => {
    onRead();
    return readNoteSection(a, ctx, fp => fingerprints.set(a.section_id, fp));
  }, budget, limits.listChars, ignored, signal);
  if (out.kind === "budget_exhausted") return out;
  if (out.kind === "held_back") return heldBack("read_note_section", { ...args });
  if (out.kind === "refused") return { kind: "refused", content: out.content, display: failed(out.reason), calls: out.calls };
  for (const { section, nextOffset } of out.read) {
    const fingerprint = fingerprints.get(section.id);
    if (fingerprint !== undefined) readFingerprints?.addPage(args.note_id, section.id, { offset: args.offset ?? 0, nextOffset, fingerprint });
  }
  throwIfStopped(signal);
  const title = await titleOf(ctx, args.note_id);
  const display: ChatToolDisplay = new Set(args.section_ids).size === 1 ? { kind: "section", noteId: args.note_id, title } : { kind: "sections", noteId: args.note_id, title, count: out.count };
  const from = args.offset ?? 0;
  const asked: AskedParts = { of: args.note_id.toLowerCase(), read: out.read.map(({ section, nextOffset }) => ({ id: section.id, from, end: nextOffset === null })), notSent: out.notSent };
  return { kind: "ok", content: out.content, display, sourceNoteId: args.note_id, asked, calls: out.calls, ...(out.cut === undefined ? {} : { cut: out.cut }) };
}

async function refusedFromToolError(ctx: McpToolCtx, filled: Args, result: CallToolResult, signal: AbortSignal): Promise<Extract<ChatToolOutcome, { kind: "refused" }>> {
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

async function displayFor(ctx: McpToolCtx, tool: Exclude<OnePageTool, "search_notes">, filled: Args, structured: Args, content: string, signal: AbortSignal): Promise<ChatToolDisplay> {
  const sent = JSON.parse(content) as Args;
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
