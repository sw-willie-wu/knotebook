import { and, eq, isNull, sql } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { transferTokens } from "../db/schema.js";

/**
 * Call after every refusal that must not burn the token and before any of the body is read; false means it was already used or has
 * expired, and the caller answers with `transferAuth.rejectInvalid`. Two concurrent uses of one token: the row lock makes the later
 * UPDATE see consumed_at set → 0 rows → false. Expiry uses DB now() like the authentication query.
 */
export async function consumeTransferToken(db: Db, transferId: string): Promise<boolean> {
  const consumed = await db
    .update(transferTokens)
    .set({ consumedAt: sql`now()` })
    .where(and(eq(transferTokens.id, transferId), isNull(transferTokens.consumedAt), sql`${transferTokens.expiresAt} > now()`))
    .returning({ id: transferTokens.id });
  return consumed.length > 0;
}
