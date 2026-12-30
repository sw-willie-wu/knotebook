import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import {
  parseSearchQuery, SEARCH_FILE_TYPES_MAX, SEARCH_GROUP_KINDS, SEARCH_GROUP_LIMIT_DEFAULT, SEARCH_LIMIT_MAX, SEARCH_PLACES_LIMIT_DEFAULT, SEARCH_QUERY_MAX, SEARCH_TERMS_MAX,
  type SearchGroupDto, type SearchGroupKind, type SearchGroupsDto, type SearchGroupsLine, type SearchQuery, type SearchSyntaxProblem,
} from "@knotebook/shared";
import type { Db } from "../db/index.js";
import { sendError } from "../http/errors.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import { errorLogFields, errorSummaryFields } from "../lib/redact-db-error.js";
import { noNul } from "../notes/schemas.js";
import { decodeGroupCursor, decodePlacesCursor, failedGroupDto, searchGroups, searchPlaces, toSearchGroupDto, toSearchPlacesDto, type SearchKeyParts } from "../notes/search-groups.js";
import { SEARCH_GROUPS_TUNING, type SearchGroupsTuning } from "../notes/search-groups-tuning.js";
import { SearchGateError, type SearchGate } from "../notes/search-gate.js";
import { UUID_RE } from "../notes/service.js";
import { SearchAbandonedError, type GroupCursor, type SearchGroupsHooks } from "../notes/tx/search-groups.js";
import { INVALID_SEARCH_TAGS_MESSAGE, resolveSearchTagFilter } from "../tags/search-filter.js";

const INVALID_QUERY = `The search text can be up to ${SEARCH_QUERY_MAX} characters and can't contain characters that can't be processed.`;
const INVALID_LIMIT = `limit must be a whole number from 1 to ${SEARCH_LIMIT_MAX}.`;
const INVALID_KINDS = `kinds must be a comma-separated list of ${SEARCH_GROUP_KINDS.join(", ")}.`;
const INVALID_KIND = `kind must be one of ${SEARCH_GROUP_KINDS.join(", ")}.`;
const INVALID_CURSOR = "The cursor is invalid. Search again from the first page.";
const CURSOR_NEEDS_ONE_KIND = "A cursor belongs to one kind: send that kind alone in kinds.";
const RATE_LIMITED = "Too many searches. Wait a moment and try again.";
const DOCUMENT_NOT_FOUND = "No note or file with that id.";
const PROBLEMS: Record<SearchSyntaxProblem, string> = {
  empty: "There is nothing to search for.",
  too_many: `The search text can have up to ${SEARCH_TERMS_MAX} words or phrases and ${SEARCH_FILE_TYPES_MAX} file types, the excluded ones included.`,
  only_excluded: "The search text only says what to leave out. Add a word to look for.",
};

const NDJSON = "application/x-ndjson";

const qSchema = z.string().max(SEARCH_QUERY_MAX, INVALID_QUERY).refine(noNul, INVALID_QUERY);
const limitSchema = z.string().regex(/^\d+$/, INVALID_LIMIT).transform(Number).pipe(z.number().int().min(1, INVALID_LIMIT).max(SEARCH_LIMIT_MAX, INVALID_LIMIT)).optional();
const isKind = (k: string): k is SearchGroupKind => (SEARCH_GROUP_KINDS as readonly string[]).includes(k);

const groupsSchema = z
  .object({
    q: qSchema.transform(s => s.trim()),
    kinds: z.string().transform(s => s.split(",")).refine((ks): ks is SearchGroupKind[] => ks.every(isKind), INVALID_KINDS).optional(),
    tags: z.string().optional(),
    limit: limitSchema,
    cursor: z.string().optional(),
  })
  .strict();

const placesSchema = z
  .object({
    q: qSchema.transform(s => s.trim()),
    kind: z.enum(SEARCH_GROUP_KINDS, { errorMap: () => ({ message: INVALID_KIND }) }),
    id: z.string(),
    limit: limitSchema,
    cursor: z.string().optional(),
  })
  .strict();

export interface SearchGroupsRouteDeps {
  db: Db;
  gate: SearchGate;
  /** Whether the site reads text out of files. */
  fileText: boolean;
  limiters: { search: FixedWindowLimiter };
  testHooks?: SearchGroupsTestHooks;
}

/** Test-only. */
export interface SearchGroupsTestHooks extends SearchGroupsHooks {
  tuning?: Partial<SearchGroupsTuning>;
}

function badSearch(reply: FastifyReply, reason: SearchSyntaxProblem): FastifyReply {
  return reply.code(400).send({ error: { code: "invalid_body", message: PROBLEMS[reason], reason } });
}

/** Aborted when the reader goes away before the reply is done. */
function goneSignal(reply: FastifyReply): AbortSignal {
  const gone = new AbortController();
  reply.raw.on("close", () => {
    if (!reply.raw.writableFinished) gone.abort();
  });
  if (reply.raw.destroyed) gone.abort();
  return gone.signal;
}

/** Rethrows what isn't about waiting for a turn or a reader who left. */
function refuse(reply: FastifyReply, err: unknown): FastifyReply {
  if (err instanceof SearchAbandonedError || (err instanceof SearchGateError && err.reason === "aborted")) return reply;
  if (err instanceof SearchGateError) return sendError(reply, 429, "too_many_requests", RATE_LIMITED);
  throw err;
}

/** Sends lines as they come; the reply becomes a stream with the first one, so that an error before it is an ordinary one. */
function lineWriter(request: FastifyRequest, reply: FastifyReply): { line(l: SearchGroupsLine): void; end(): void } {
  const raw = reply.raw;
  const start = () => {
    reply.hijack();
    // Without a listener, a write to a destroyed socket becomes an unhandled error event.
    raw.on("error", err => request.log.warn({ ...errorSummaryFields(err) }, "search stream socket error"));
    // nginx otherwise holds the lines back until the last one.
    raw.writeHead(200, { "content-type": `${NDJSON}; charset=utf-8`, "cache-control": "no-cache", "x-accel-buffering": "no", "x-content-type-options": "nosniff" });
  };
  return {
    line(l) {
      if (raw.destroyed || raw.writableEnded) return;
      if (!raw.headersSent) start();
      raw.write(`${JSON.stringify(l)}\n`);
    },
    end() {
      if (!raw.writableEnded) raw.end();
    },
  };
}

export function searchGroupsRoutes(deps: SearchGroupsRouteDeps) {
  const { db, gate, fileText, limiters, testHooks } = deps;
  const tuning: SearchGroupsTuning = { ...SEARCH_GROUPS_TUNING, ...testHooks?.tuning };

  return async function register(app: FastifyInstance): Promise<void> {
    const preHandler = app.authenticateTokenOrSession("notes:read");

    app.get("/api/search/groups", { preHandler }, async (request, reply) => {
      const parsed = groupsSchema.safeParse(request.query ?? {});
      if (!parsed.success) return sendError(reply, 400, "invalid_body", parsed.error.issues[0]?.message ?? INVALID_QUERY);
      const search = parseSearchQuery(parsed.data.q);
      if (!search.ok) return badSearch(reply, search.reason);
      const { query } = search;
      const kinds = [...new Set(parsed.data.kinds ?? SEARCH_GROUP_KINDS)];
      const userId = request.user!.id;
      let tagIds: string[] = [];
      if (parsed.data.tags !== undefined) {
        const resolved = await resolveSearchTagFilter(db, userId, parsed.data.tags);
        if (resolved === null) return sendError(reply, 400, "invalid_tags", INVALID_SEARCH_TAGS_MESSAGE);
        tagIds = resolved;
      }
      const key: SearchKeyParts = { query, tagIds, fileText };
      const sent = parsed.data.cursor ?? null;
      let cursor: GroupCursor | null = null;
      if (sent !== null) {
        if (kinds.length !== 1) return sendError(reply, 400, "invalid_body", CURSOR_NEEDS_ONE_KIND);
        cursor = decodeGroupCursor(sent, key, kinds[0]!);
        if (cursor === null) return sendError(reply, 400, "invalid_body", INVALID_CURSOR);
      }
      if (!limiters.search.consume(userId)) return sendError(reply, 429, "too_many_requests", RATE_LIMITED);

      const lines = request.headers.accept?.toLowerCase().includes(NDJSON) === true ? lineWriter(request, reply) : null;
      const groups: SearchGroupDto[] = [];
      // Sent with the first kind that was searched: once a line is out, a failure can't be answered with an ordinary error.
      let unsearched: SearchGroupDto[] = query.fileTypes.length > 0 && kinds.includes("note") ? [{ kind: "note", total: 0, results: [], nextCursor: null, notApplicable: true }] : [];
      const add = (group: SearchGroupDto | null) => {
        for (const g of group === null ? unsearched : [...unsearched, group]) {
          if (lines === null) groups.push(g);
          else lines.line({ group: g });
        }
        unsearched = [];
      };
      try {
        await searchGroups(db, {
          scope: { userId, tagIds }, query, kinds: kinds.filter(k => k !== "note" || unsearched.length === 0), limit: parsed.data.limit ?? SEARCH_GROUP_LIMIT_DEFAULT, fileText, cursor, tuning,
          gate, signal: goneSignal(reply), hooks: testHooks,
          // An API client may well run several searches at once and want them all.
          typed: request.authKind === "session" && sent === null,
          onGroup: (kind, group) => add(group === null ? failedGroupDto(kind, sent) : toSearchGroupDto(key, group, sent)),
          onError: (kind, err) => request.log.error({ ...errorLogFields(err), kind }, "search of one kind failed"),
        });
      } catch (err) {
        return refuse(reply, err);
      }
      add(null);
      if (lines !== null) {
        lines.line({ done: true, fileText });
        lines.end();
        return reply;
      }
      groups.sort((a, b) => SEARCH_GROUP_KINDS.indexOf(a.kind) - SEARCH_GROUP_KINDS.indexOf(b.kind));
      const body: SearchGroupsDto = { groups, fileText };
      return reply.send(body);
    });

    app.get("/api/search/places", { preHandler }, async (request, reply) => {
      const parsed = placesSchema.safeParse(request.query ?? {});
      if (!parsed.success) return sendError(reply, 400, "invalid_body", parsed.error.issues[0]?.message ?? INVALID_QUERY);
      const search = parseSearchQuery(parsed.data.q);
      if (!search.ok) return badSearch(reply, search.reason);
      const query: SearchQuery = search.query;
      const { kind } = parsed.data;
      if (!UUID_RE.test(parsed.data.id)) return sendError(reply, 404, "not_found", DOCUMENT_NOT_FOUND);
      const id = parsed.data.id.toLowerCase();
      const userId = request.user!.id;
      const key = { query, fileText };
      const sent = parsed.data.cursor ?? null;
      const afterOrd = sent === null ? null : decodePlacesCursor(sent, key, kind, id);
      if (sent !== null && afterOrd === null) return sendError(reply, 400, "invalid_body", INVALID_CURSOR);
      if (!limiters.search.consume(userId)) return sendError(reply, 429, "too_many_requests", RATE_LIMITED);

      try {
        const found = await searchPlaces(db, gate, {
          scope: { userId, tagIds: [] }, query, kind, id, limit: parsed.data.limit ?? SEARCH_PLACES_LIMIT_DEFAULT, fileText, afterOrd, tuning, signal: goneSignal(reply), hooks: testHooks,
        });
        if (found.kind === "not_found") return sendError(reply, 404, "not_found", DOCUMENT_NOT_FOUND);
        return reply.send(toSearchPlacesDto(key, kind, id, found, sent));
      } catch (err) {
        return refuse(reply, err);
      }
    });
  };
}
