import type { Pool } from "pg";
import type { Db } from "../src/db/index.js";
import { noteReferences, noteSearchSections } from "../src/db/schema.js";
import { ATTACHMENT_SOURCE } from "../src/notes/search-source.js";
import { insertLibraryFile, insertUpload, seedExtraction, seedItemExtraction } from "./extraction-helpers.js";

export type RtSeg = { kind?: "page" | "slide" | "sheet" | "section"; number: number; text: string; label?: string; source?: "text_layer" | "ocr" | "none" };

export async function seedLibraryFileWithText(
  db: Db,
  space: { ownerId: string } | { groupId: string },
  segs: readonly RtSeg[],
  opts?: { fileName?: string | null; mime?: string; status?: "done" | "partial" },
): Promise<string> {
  const id = await insertLibraryFile(db, space, {
    ...(opts?.fileName !== undefined ? { fileName: opts.fileName } : {}),
    ...(opts?.mime !== undefined ? { mime: opts.mime } : {}),
  });
  await seedItemExtraction(db, id, {
    status: opts?.status ?? "done",
    segments: segs.map(s => ({ kind: s.kind ?? "page", number: s.number, text: s.text, label: s.label ?? "", source: s.source ?? "text_layer" })),
  });
  return id;
}

export async function referenceItem(db: Db, noteId: string, itemId: string): Promise<void> {
  await db.insert(noteReferences).values({ noteId, targetItemId: itemId });
}

/** A one-page extracted attachment of `noteId` with the index row the attachment sync writes for it. */
export async function seedAttachmentWithText(db: Db, noteId: string, uploaderId: string, text: string): Promise<string> {
  const uploadId = await insertUpload(db, noteId, uploaderId);
  await seedExtraction(db, uploadId, { status: "done", segments: [{ number: 1, source: "text_layer", text }] });
  await db.insert(noteSearchSections).values({ noteId, sourceKind: ATTACHMENT_SOURCE, sourceId: uploadId, sectionId: "p1", ord: 0, heading: "", body: text });
  return uploadId;
}

export type PlanNode = {
  "Node Type": string;
  "Relation Name"?: string;
  "Index Name"?: string;
  "Actual Loops"?: number;
  "Actual Rows"?: number;
  "Rows Removed by Filter"?: number;
  "Rows Removed by Index Recheck"?: number;
  Plans?: PlanNode[];
};

/**
 * Rows every `space_item_segments` scan in the plan read, returned or filtered out, summed over its loops. EXPLAIN gives per-loop
 * averages rounded to whole rows, so the sum is exact only when every loop of a node reads the same number of rows.
 */
export function segmentRowsRead(node: PlanNode): number {
  const self =
    node["Relation Name"] === "space_item_segments"
      ? ((node["Actual Rows"] ?? 0) + (node["Rows Removed by Filter"] ?? 0) + (node["Rows Removed by Index Recheck"] ?? 0)) * (node["Actual Loops"] ?? 0)
      : 0;
  return self + (node.Plans ?? []).reduce((n, child) => n + segmentRowsRead(child), 0);
}

export async function explainJson(pool: Pool, sql: string, params: unknown[]): Promise<PlanNode> {
  const client = await pool.connect();
  try {
    await client.query("begin");
    await client.query("set local jit = off");
    const r = await client.query(`explain (analyze, format json) ${sql}`, params);
    await client.query("rollback");
    return (r.rows[0]["QUERY PLAN"] as Array<{ Plan: PlanNode }>)[0]!.Plan;
  } finally {
    client.release();
  }
}
