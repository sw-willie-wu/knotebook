/**
 * Never use the query as a LIKE/ILIKE pattern (`%`/`_` would be wildcards); the trigram path
 * escapes it with `escapeLike`. No cursor paging: the leading ORDER BY key is rank. Matches
 * are added in note order until the next would exceed `MCP_SEARCH_WIRE_BUDGET` (50 notes × 3
 * matches ≈ 328 000 can exceed the 262 144 sentinel); the first match that would exceed it
 * stops the loop (no skip-and-retry) and sets top-level `matchesTruncated: true`. List and
 * matches come from one REPEATABLE READ READ ONLY transaction. Four variants: by `canRead`
 * (`collab && editing` at registration; without read tools nothing mentions read_note_section/outline),
 * and by whether an extractor is configured (only then are attachment rows searched and
 * read_note_attachment mentioned, since only then is it registered). `matchedOn` is per note
 * (one top-level value means nothing for a mixed list). Uses its own `search` limiter, charged before the query; it
 * doesn't touch `contentRead`.
 */
import { z } from "zod";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { parseSearchTerms, SEARCH_TERMS_MAX, SEARCH_TERMS_MODES, type NoteSearchAttachmentDto, type NoteSearchReferenceDto } from "@knotebook/shared";
import { noNul } from "../../notes/schemas.js";
import { groupMatchesByNote, matchedTermsOf, matchOrigin, searchNotesForUser, snippetWindowOf } from "../../notes/search-query.js";
import { SEARCH_MATCHES_PER_NOTE, type NoteSearchRow, type NotesWithin, type SearchMatchRow } from "../../notes/search-sql.js";
import { buildSnippet } from "../../notes/search-snippet.js";
import { noteSummariesForModel, noteSummarySchema, type NoteSummaryForModel } from "../dto.js";
import { MCP_SEARCH_WIRE_BUDGET, MCP_SNIPPET_MAX, MCP_TEXT_MAX, escapedLength, truncateText } from "../limits.js";
import { toolError, toolResult } from "../tool-result.js";
import { countWithinWireBudget, wireCost } from "../wire-budget.js";
import type { McpToolCtx } from "../context.js";

const DEFAULT_LIMIT = 20;
const MAX_LIMIT = 50;
const MAX_QUERY = 200;
/** `,"matchesTruncated":true` in both copies is about 50 (24 + 26). */
const MATCHES_TRUNCATED_RESERVE = 64;

// Model-facing: each variant says only what is true on its deployment shape (pinned in test/mcp-search.test.ts).
const DESC_HEAD =
  "Find notes among the ones you can see by text in their title or body. Matching is case-insensitive and literal. " +
  "Separate keywords with spaces (there is no word segmentation, so CJK keywords need spaces too) and put a phrase in double quotes; " +
  `up to ${SEARCH_TERMS_MAX} keywords. By default a note must contain every keyword, each in its title or body; set \`keywords\` to \`any\` to match any of them. ` +
  "Notes whose title matches come first — exact titles, then titles that start with your text, then the rest — then notes that match only in the body; " +
  "with several keywords, notes containing more of them come first. ";
// The "counts as a body match" clause is what keeps "title or body" above true for file names and attachment text.
const SCOPE_UNCONFIGURED =
  "Also matches the names of library files the note references in its own space; such a match counts as a body match. Attachments are not searched. ";
const SCOPE_CONFIGURED =
  "Also searches the text extracted from the note's attachments, and the extracted text and names of the library files it references in its own space; " +
  "such a match counts as a body match. Read a match in an attachment's or a referenced file's text with read_note_attachment. ";

export const SEARCH_TERMS_INVALID_MESSAGE = `Give 1 to ${SEARCH_TERMS_MAX} keywords: separate them with spaces, or put a phrase in double quotes.`;

export function searchNotesDescription(canRead: boolean, hasExtractor: boolean): string {
  const list =
    "A body match lists up to 3 matches, those containing the most keywords first, then sections in document order, " +
    `${hasExtractor ? "then attachments, then referenced files' text, " : ""}then referenced file names, each with an excerpt near the first hit; `;
  const tail = canRead
    ? "pass a note section's `sectionId` to read_note_section. `matches` can be empty for a body match; read the note's outline then. " +
      `Saved changes are usually searchable within seconds${hasExtractor ? " (a file's text once extracted)" : ""}, ` +
      "but right after an upgrade older notes may match by title only for a while."
    : "`matches` can be empty for a body match.";
  return DESC_HEAD + (hasExtractor ? SCOPE_CONFIGURED : SCOPE_UNCONFIGURED) + list + tail;
}

const REFS_SECTION_ID = "`_refs`: a referenced library file's name matched; list_note_references lists them.";

function sectionIdDescription(canRead: boolean, hasExtractor: boolean): string {
  const noteSection = canRead ? "For a note section, pass this to read_note_section" : "For a note section, the section's id";
  return `${noteSection}${hasExtractor ? "; with `attachment`, or `reference` that has `kind`, pass it to read_note_attachment as `section_id`" : ""}. ${REFS_SECTION_ID}`;
}

export const SEARCH_RATE_LIMITED_MESSAGE = "Too many searches right now. Wait a moment before searching again.";

export const searchNotesInput = {
  // The first two input-safety layers are in the schema (`noNul`); the third is drizzle's parameterization. MCP doesn't trim.
  query: z
    .string()
    .min(1)
    .max(MAX_QUERY)
    .refine(noNul)
    .describe("Keywords to look for in note titles and body text, separated by spaces; a phrase in double quotes is one keyword. Matched literally — `%` and `_` are not wildcards."),
  keywords: z
    .enum(SEARCH_TERMS_MODES)
    .optional()
    .describe("`all` (default): a note must contain every keyword. `any`: at least one, notes with more keywords first."),
  limit: z
    .number()
    .int()
    .min(1)
    .max(MAX_LIMIT)
    .optional()
    .describe(`How many notes to return, 1 to ${MAX_LIMIT}. Defaults to ${DEFAULT_LIMIT}.`),
};

const referenceOutput = z
  .object({ itemId: z.string(), name: z.string() })
  .optional()
  .describe("For `_refs`: the referenced library file.");

const referenceOutputConfigured = z
  .object({
    itemId: z.string(),
    name: z.string(),
    kind: z.enum(["page", "slide", "sheet", "section"]).optional(),
    number: z.number().int().optional(),
    label: z.string().optional(),
    machineRecognized: z.literal(true).optional().describe("Recognised by OCR; may contain errors."),
  })
  .optional()
  .describe(
    "The referenced library file. With `kind`, the match is in that part of the file's text: pass `itemId` to read_note_attachment as `space_item_id`. " +
      "Without `kind`, only its name matched (`_refs`). Tell files apart by `itemId`: `name` can differ."
  );

const attachmentOutput = z
  .object({
    uploadId: z.string(),
    name: z.string(),
    kind: z.enum(["page", "slide", "sheet", "section"]),
    number: z.number().int(),
    label: z.string().optional(),
    machineRecognized: z.literal(true).optional().describe("Recognised by OCR; may contain errors."),
  })
  .optional()
  .describe("For a match in an attachment.");

export function searchNotesOutputFor(canRead: boolean, hasExtractor: boolean) {
  const match = z.object({
    sectionId: z.string().describe(sectionIdDescription(canRead, hasExtractor)),
    heading: z
      .string()
      .max(MCP_TEXT_MAX)
      .describe(`The section's heading${hasExtractor ? " or a file part's label" : ""}, cut at 200 characters as written in JSON. Empty for \`_top\`${hasExtractor ? ", \`_refs\` and an unlabelled part" : " and \`_refs\`"}.`),
    headingTruncated: z.literal(true).optional().describe("Present only when `heading` was cut."),
    snippet: z.string().max(MCP_SNIPPET_MAX).describe("An excerpt near the first hit, cut at 160 characters as written in JSON."),
    matchedTerms: z.array(z.string()).optional().describe("Only with several keywords: the ones this match contains."),
    ...(hasExtractor ? { attachment: attachmentOutput } : {}),
    reference: hasExtractor ? referenceOutputConfigured : referenceOutput,
  });
  const hit = noteSummarySchema.extend({
    matchedOn: z
      .enum(["title", "body", "both"])
      .describe(`Whether your text was found in the title, the body, or both (a referenced file name${hasExtractor ? " or text, or an attachment's text," : ""} counts as the body).`),
    matches: z
      .array(match)
      .max(SEARCH_MATCHES_PER_NOTE)
      .describe("Up to 3 places that contain your text, in the order the tool description gives. Empty when `matchedOn` is `title`, and can be empty for a body match."),
    matchedTerms: z.array(z.string()).optional().describe("Only with several keywords: the ones this note contains, in its title or body."),
  });
  return {
    notes: z.array(hit).describe("The matching notes, best match first."),
    truncated: z
      .boolean()
      .describe("True when more notes matched than were returned. Narrow the query — there is no next page."),
    matchesTruncated: z
      .literal(true)
      .optional()
      .describe("Present when some matches were left out to keep this reply small. Ask for fewer notes with `limit`."),
  };
}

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

/** `within` is only for AI chat; registration never passes it. */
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
