import { and, eq, sql, type SQL } from "drizzle-orm";
import { MAX_SPACE_LINKS } from "@knotebook/shared";
import type { Tx } from "../../db/tx.js";
import { spaceItems } from "../../db/schema.js";
import { TxAbort } from "../../http/tx-abort.js";
import { LINK_LIMIT_MESSAGE } from "../../references/messages.js";
import type { StorageSpace } from "../../storage/space.js";

function spaceLinksWhere(space: StorageSpace): SQL {
  const col = space.kind === "user" ? spaceItems.ownerId : spaceItems.groupId;
  return and(eq(spaceItems.kind, "link"), eq(col, space.id))!;
}

/** The caller holds `lockSpaceInTx(space)`; `url` is already normalized (the unique index compares the stored text exactly). */
export async function findSpaceLinkInTx(tx: Tx, space: StorageSpace, url: string): Promise<{ id: string } | null> {
  const [row] = await tx.select({ id: spaceItems.id }).from(spaceItems).where(and(spaceLinksWhere(space), eq(spaceItems.url, url)));
  return row ?? null;
}

/** The caller holds `lockSpaceInTx(space)`: without it two inserts of one URL end in 23505 and the link count is a stale read. `title` is only used when a link is created; a reused link keeps its stored title. */
export async function findOrCreateSpaceLinkInTx(
  tx: Tx,
  input: { space: StorageSpace; url: string; title: string | null; createdBy: string },
): Promise<{ itemId: string; created: boolean }> {
  const existing = await findSpaceLinkInTx(tx, input.space, input.url);
  if (existing) return { itemId: existing.id, created: false };
  const [count] = await tx.select({ n: sql<number>`count(*)::int` }).from(spaceItems).where(spaceLinksWhere(input.space));
  if ((count?.n ?? 0) >= MAX_SPACE_LINKS) throw new TxAbort(409, "link_limit_reached", LINK_LIMIT_MESSAGE);
  const [row] = await tx
    .insert(spaceItems)
    .values({
      ...(input.space.kind === "user" ? { ownerId: input.space.id } : { groupId: input.space.id }),
      kind: "link",
      createdBy: input.createdBy,
      url: input.url,
      title: input.title,
    })
    .returning({ id: spaceItems.id });
  return { itemId: row!.id, created: true };
}
