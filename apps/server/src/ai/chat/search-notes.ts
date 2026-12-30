/**
 * The AI chat's own note search: it still finds and reports files as matches of the note they are in, and with several
 * keywords wants all of them. The MCP tool of the same name lists files on their own.
 */
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { parseSearchTerms, SEARCH_TERMS_MAX, SEARCH_TERMS_MODES, type NoteSearchAttachmentDto, type NoteSearchReferenceDto } from "@knotebook/shared";
import type { McpToolCtx } from "../../mcp/context.js";
import { noteSummariesForModel, type NoteSummaryForModel } from "../../mcp/dto.js";
import { MCP_SEARCH_WIRE_BUDGET, MCP_SNIPPET_MAX, escapedLength, truncateText } from "../../mcp/limits.js";
import { toolError, toolResult } from "../../mcp/tool-result.js";
import { SEARCH_RATE_LIMITED_MESSAGE } from "../../mcp/tools/search-notes.js";
import { countWithinWireBudget, wireCost } from "../../mcp/wire-budget.js";
import { noNul } from "../../notes/schemas.js";
import { groupMatchesByNote, matchedTermsOf, matchOrigin, searchNotesForUser, snippetWindowOf } from "../../notes/search-query.js";
import { buildSnippet } from "../../notes/search-snippet.js";
import type { NoteSearchRow, NotesWithin, SearchMatchRow } from "../../notes/search-sql.js";

const DEFAULT_LIMIT = 20;
const MAX_QUERY = 200;
/** `,"matchesTruncated":true` in both copies is about 50 (24 + 26). */
const MATCHES_TRUNCATED_RESERVE = 64;

const SEARCH_TERMS_INVALID_MESSAGE = `Give 1 to ${SEARCH_TERMS_MAX} keywords: separate them with spaces, or put a phrase in double quotes.`;

export const searchNotesInput = {
  query: z
    .string()
    .min(1)
    .max(MAX_QUERY)
    .refine(noNul),
  keywords: z
    .enum(SEARCH_TERMS_MODES)
    .optional(),
};

export interface SearchMatchForModel {
  sectionId: string;
  heading: string;
  headingTruncated?: true;
  snippet: string;
  matchedTerms?: string[];
  attachment?: NoteSearchAttachmentDto;
  reference?: NoteSearchReferenceDto;
}

type MatchedOn = "title" | "body" | "both";
type SearchHitForModel = NoteSummaryForModel & { matchedOn: MatchedOn; matches: SearchMatchForModel[]; matchedTerms?: string[] };

export function assembleSearchPayload(
  notes: SearchHitForModel[],
  candidates: SearchMatchForModel[][],
  truncated: boolean,
  budget: number = MCP_SEARCH_WIRE_BUDGET,
): { notes: SearchHitForModel[]; truncated: boolean; matchesTruncated?: true } {
  // Multi-keyword `matchedTerms` repeats up to 200 query code units (each up to 13 wire units when JSON-escaped and
  // mirrored) on every note, so 50 worst-case notes can exceed `budget` even before any section matches are added.
  // Trim the trailing notes under the same wire budget and mark `truncated: true` so the reply never exceeds the cap.
  const base = wireCost({ notes: [], truncated: false }) + MATCHES_TRUNCATED_RESERVE;
  const keptCount = countWithinWireBudget(notes.map(n => wireCost(n)), base, budget);
  const keptNotes = keptCount < notes.length ? notes.slice(0, keptCount) : notes;
  const notesTruncated = truncated || keptCount < notes.length;
  let total = wireCost({ notes: keptNotes, truncated: notesTruncated }) + MATCHES_TRUNCATED_RESERVE;
  let cut = false;
  outer: for (let i = 0; i < keptNotes.length; i += 1) {
    for (const m of candidates[i] ?? []) {
      const c = wireCost(m) + 2; // Two copies of the comma; an upper bound
      if (total + c > budget) {
        cut = true;
        break outer;
      }
      total += c;
      keptNotes[i]!.matches.push(m);
    }
  }
  return cut ? { notes: keptNotes, truncated: notesTruncated, matchesTruncated: true as const } : { notes: keptNotes, truncated: notesTruncated };
}

function matchedOnOf(row: NoteSearchRow): MatchedOn {
  if (row.titleHit && row.bodyHit) return "both";
  return row.titleHit ? "title" : "body";
}

function toMatch(m: SearchMatchRow, terms: readonly string[]): SearchMatchForModel {
  const heading = truncateText(m.heading);
  const snippet = buildSnippet(snippetWindowOf(m, terms), MCP_SNIPPET_MAX, escapedLength);
  const matchedTerms = matchedTermsOf(m.ps, terms);
  return {
    sectionId: m.section_id, heading: heading.text, ...(heading.truncated ? { headingTruncated: true as const } : {}), snippet,
    ...(matchedTerms !== undefined ? { matchedTerms } : {}),
    ...matchOrigin(m, heading.text, name => truncateText(name).text),
  };
}

export interface SearchNotesArgs {
  query: string;
  keywords?: "all" | "any";
  limit?: number;
}

export async function searchNotes(args: SearchNotesArgs, ctx: McpToolCtx, within?: NotesWithin): Promise<CallToolResult> {
  const terms = parseSearchTerms(args.query);
  if (terms === null || terms.length === 0) return toolError("invalid_body", SEARCH_TERMS_INVALID_MESSAGE);
  if (!ctx.limiters.search.consume(ctx.userId)) return toolError("too_many_requests", SEARCH_RATE_LIMITED_MESSAGE);
  const limit = args.limit ?? DEFAULT_LIMIT;
  const { rows, matches } = await searchNotesForUser(ctx.db, { userId: ctx.userId, terms, mode: args.keywords ?? "all", limit, includeAttachments: ctx.attachmentText !== null, ...within });
  const truncated = rows.length > limit;
  const page = truncated ? rows.slice(0, limit) : rows;
  const byNote = groupMatchesByNote(matches);
  const summaries = await noteSummariesForModel(ctx.db, page);
  const notes: SearchHitForModel[] = page.map((row, i) => {
    const matchedTerms = matchedTermsOf(row.termHits, terms);
    return { ...summaries[i]!, matchedOn: matchedOnOf(row), matches: [], ...(matchedTerms !== undefined ? { matchedTerms } : {}) };
  });
  const candidates = page.map(row => (row.bodyHit ? (byNote.get(row.id) ?? []).map(m => toMatch(m, terms)) : []));
  return toolResult(assembleSearchPayload(notes, candidates, truncated));
}
