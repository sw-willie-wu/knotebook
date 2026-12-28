import { eq } from "drizzle-orm";
import type { ChatNoteReason } from "@knotebook/shared";
import { aiChatNotes, groups } from "../../../db/schema.js";
import type { Tx } from "../../../db/tx.js";

export interface NewChatNote {
  /** Chosen by the caller, who needs it before the commit to mark the draft as being created. */
  id: string;
  messageId: string;
  title: string;
  markdown: string;
  groupId: string | null;
  sourceNoteIds: readonly string[];
  leftOut: number;
  reason: ChatNoteReason | null;
}

/** Runs in the transaction that stores the answer. */
export async function insertChatNoteInTx(tx: Tx, n: NewChatNote): Promise<void> {
  // The group may have been deleted since it was looked up; a failing foreign key would cost the answer too.
  const [group] = n.groupId === null ? [] : await tx.select({ id: groups.id }).from(groups).where(eq(groups.id, n.groupId)).for("key share");
  await tx.insert(aiChatNotes).values({ ...n, groupId: group?.id ?? null, sourceNoteIds: [...n.sourceNoteIds] });
}
