import { eq } from "drizzle-orm";
import type { DbOrTx } from "../db/tx.js";
import { siteSettings } from "../db/schema.js";

export type AttachmentOcrMode = "off" | "sidecar" | "model";

const MODES: ReadonlySet<string> = new Set<AttachmentOcrMode>(["off", "sidecar", "model"]);

/** A missing row reads as the column default. */
export async function readOcrMode(db: DbOrTx): Promise<AttachmentOcrMode> {
  const [row] = await db.select({ mode: siteSettings.attachmentOcrMode }).from(siteSettings).where(eq(siteSettings.singleton, true)).limit(1);
  return row !== undefined && MODES.has(row.mode) ? (row.mode as AttachmentOcrMode) : "sidecar";
}
