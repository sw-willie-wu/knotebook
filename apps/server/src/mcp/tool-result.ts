/**
 * Only our own results. The SDK builds its own errors (unknown tool, schema mismatch, ...)
 * without `code` or `structuredContent`, so "every error carries `code`" is false. The SDK
 * also validates the whole result outside `runTool()`'s try/catch, so a failure there is a
 * JSON-RPC protocol error, not a `toolError` (see `toolResultWithImage`). Both builders share the
 * mirror rule (`content[0].text` is exactly `JSON.stringify(structuredContent)`), so they live together.
 */
import type { FastifyBaseLogger } from "fastify";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import type { ErrorCode } from "@knotebook/shared";
import { errorLogFields } from "../lib/redact-db-error.js";
import type { McpTestHooks } from "./hooks.js";
import { UNREAD_FIELD, type UnreadNotice } from "./unread-notice.js";

type TextBlock = { type: "text"; text: string };

export type ToolErrorPayload = { code: ErrorCode; message: string } & Record<string, unknown>;

export type ToolErrorResult = CallToolResult & {
  isError: true;
  content: TextBlock[];
  structuredContent: ToolErrorPayload;
};

/** `extra` is used only by `edit_note`'s `fingerprint_mismatch` outline; remove it if that changes. */
export function toolError(code: ErrorCode, message: string, extra?: Record<string, unknown>): ToolErrorResult {
  const structuredContent: ToolErrorPayload = { code, message, ...(extra ?? {}) };
  return {
    isError: true,
    content: [{ type: "text", text: JSON.stringify(structuredContent) }],
    structuredContent,
  };
}

/** Both sides are returned: with an `outputSchema` the SDK doesn't build `content`, and older clients read only `content`. */
export function toolResult<T extends Record<string, unknown>>(payload: T): CallToolResult {
  return { content: [{ type: "text", text: JSON.stringify(payload) }], structuredContent: payload };
}

/**
 * The image block is a second element outside `structuredContent` (base64 appears once on
 * the wire). The SDK's whole-result validation runs outside `runTool()`'s try/catch, so a
 * failure would be a protocol error; unreachable today (valid base64, string mimeType). Cost: one
 * `atob` plus one object copy over a string up to about 7 MB per success; acceptable.
 */
export function toolResultWithImage<T extends Record<string, unknown>>(
  payload: T,
  image: { data: string; mimeType: string }
): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }, { type: "image", data: image.data, mimeType: image.mimeType }],
    structuredContent: payload,
  };
}

/**
 * Like `toolResultWithImage`, keeping `content[0]` as the exact JSON mirror of `structuredContent`
 * and placing a large text payload (e.g. SVG XML source) in `content[1]` outside `structuredContent`
 * so it appears once on the wire.
 */
export function toolResultWithText<T extends Record<string, unknown>>(
  payload: T,
  text: string
): CallToolResult {
  return {
    content: [{ type: "text", text: JSON.stringify(payload) }, { type: "text", text }],
    structuredContent: payload,
  };
}

/** Never includes the exception's message. */
export const INTERNAL_MESSAGE = "The server hit an unexpected error handling this tool call.";

export interface RunToolCtx {
  log: FastifyBaseLogger;
  hooks?: McpTestHooks;
  /** Runs after the tool, so `list_notifications` reports what is left after it moved the read point. */
  unreadNotice?: () => Promise<UnreadNotice | null>;
}

/**
 * Unexpected exceptions become a fixed "internal" message: the SDK's own catch would put the raw
 * `error.message` into the model's context. Only try/catch, the hook and the unread notice; scope checks and limiter
 * charges belong to `require*Scope()`.
 * The notice becomes the last key of `structuredContent`, and `content[0]` is rebuilt so the mirror rule still holds; a result
 * without `structuredContent` gets its message as a last text item instead. The list wire budgets don't count it: under about
 * 1 KB in both copies, it fits in the room `MCP_LIST_WIRE_BUDGET` leaves for the envelope.
 */
export async function runTool<T extends CallToolResult>(
  name: string,
  ctx: RunToolCtx,
  fn: () => Promise<T>
): Promise<T | ToolErrorResult> {
  let result: T | ToolErrorResult;
  try {
    ctx.hooks?.beforeTool?.(name);
    result = await fn();
  } catch (err) {
    ctx.log.error({ ...errorLogFields(err), tool: name }, "MCP 工具丟出未預期的例外");
    result = toolError("internal", INTERNAL_MESSAGE);
  }
  const notice = await unreadNoticeOrNull(name, ctx);
  if (notice === null) return result;
  if (result.structuredContent === undefined) {
    return { ...result, content: [...result.content, { type: "text", text: notice.message }] } as T | ToolErrorResult;
  }
  const structuredContent = { ...result.structuredContent, [UNREAD_FIELD]: notice };
  return {
    ...result,
    structuredContent,
    content: [{ type: "text", text: JSON.stringify(structuredContent) }, ...result.content.slice(1)],
  } as T | ToolErrorResult;
}

async function unreadNoticeOrNull(name: string, ctx: RunToolCtx): Promise<UnreadNotice | null> {
  if (ctx.unreadNotice === undefined) return null;
  try {
    return await ctx.unreadNotice();
  } catch (err) {
    ctx.log.warn({ ...errorLogFields(err), tool: name }, "MCP 未讀通知提示算不出來，這次結果不附");
    return null;
  }
}
