import type { FastifyBaseLogger, FastifyInstance } from "fastify";
import type { TokenScope } from "@knotebook/shared";
import { SEARCH_GROUPS_TUNING } from "../notes/search-groups-tuning.js";
import type { McpToolCtx } from "./context.js";
import type { McpRouteDeps } from "../routes/mcp.js";

export interface McpCtxIdentity { log: FastifyBaseLogger; userId: string; userHandle: string; tokenId: string | null; authKind: "token" | "session"; tokenScope: TokenScope | null }

/** One builder for MCP and chat, so both contexts have the same fields; given the same deps they share limiter instances, hooks and the extractor view. */
export function buildMcpToolCtx(app: FastifyInstance, deps: McpRouteDeps, publicOrigin: string, who: McpCtxIdentity): McpToolCtx {
  return {
    db: deps.db, collab: deps.collab, notifications: deps.notifications, editing: deps.editing, presence: deps.presence, writes: deps.writes,
    limiters: deps.limiters,
    search: { gate: app.searchGate, tuning: { ...SEARCH_GROUPS_TUNING, ...deps.searchGroupsTestHooks?.tuning }, hooks: deps.searchGroupsTestHooks },
    log: who.log, userId: who.userId, userHandle: who.userHandle, tokenId: who.tokenId, authKind: who.authKind, tokenScope: who.tokenScope,
    publicOrigin,
    hooks: deps.testHooks, groupTestHook: deps.groupTestHook, collabHooks: deps.collabHooks, uploadsDir: deps.uploadsDir,
    attachmentText: deps.config.extractor === null ? null : { formats: () => app.extraction.status().capabilities?.formats ?? [] },
    storageLockTimeoutMs: deps.storageLockTimeoutMs, versions: deps.versions, slugUpdateTestHook: deps.slugUpdateTestHook,
    noteCreateHooks: deps.noteCreateHooks, searchIndexHooks: deps.searchIndexHooks, knowledgeIndexHooks: deps.knowledgeIndexHooks,
  };
}
