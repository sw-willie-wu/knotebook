import webpush from "web-push";
import { eq } from "drizzle-orm";
import { pushVapidKeys } from "../db/schema.js";
import type { DbOrTx } from "../db/tx.js";

export interface VapidKeys {
  publicKey: string;
  privateKey: string;
}

export const LOOPBACK_VAPID_SUBJECT = "mailto:push@knotebook.invalid";

export function vapidSubject(publicUrl: URL): string {
  return publicUrl.protocol === "https:" ? publicUrl.origin : LOOPBACK_VAPID_SUBJECT;
}

// Insert-then-read so concurrent first calls converge on the single winning row. The private key is stored in plain text:
// anyone who can read the database already has every endpoint and payload, and encrypting it would only add a
// failure mode when APP_SECRET is rotated.
export async function loadOrCreateVapidKeys(db: DbOrTx): Promise<VapidKeys> {
  const generated = webpush.generateVAPIDKeys();
  await db.insert(pushVapidKeys).values({ publicKey: generated.publicKey, privateKey: generated.privateKey }).onConflictDoNothing();
  const [row] = await db.select({ publicKey: pushVapidKeys.publicKey, privateKey: pushVapidKeys.privateKey }).from(pushVapidKeys).where(eq(pushVapidKeys.singleton, true));
  if (!row) throw new Error("VAPID key row missing after insert");
  return row;
}
