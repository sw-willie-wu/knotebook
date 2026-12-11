import { and, desc, eq, notInArray, sql } from "drizzle-orm";
import { PUSH_SUBSCRIPTIONS_PER_USER, type PushSubscriptionInput, type PushSubscriptionResultDto } from "@knotebook/shared";
import type { Db } from "../db/index.js";
import { pushSubscriptions, users } from "../db/schema.js";

export async function syncPushSubscription(
  db: Db,
  input: { userId: string; sessionId: string } & PushSubscriptionInput,
): Promise<PushSubscriptionResultDto> {
  // Deleted whoever owns it: the browser on this device is no longer reachable by the account that held it before.
  if (!input.enabled || !input.keys) {
    await db.delete(pushSubscriptions).where(eq(pushSubscriptions.endpoint, input.endpoint));
    return { bound: false };
  }
  const values = {
    userId: input.userId,
    sessionId: input.sessionId,
    endpoint: input.endpoint,
    p256dh: input.keys.p256dh,
    auth: input.keys.auth,
    locale: input.locale,
  };
  await db
    .insert(pushSubscriptions)
    .values(values)
    .onConflictDoUpdate({
      target: pushSubscriptions.endpoint,
      set: { userId: values.userId, sessionId: values.sessionId, p256dh: values.p256dh, auth: values.auth, locale: values.locale, updatedAt: sql`now()` },
    });
  const keep = db
    .select({ id: pushSubscriptions.id })
    .from(pushSubscriptions)
    .where(eq(pushSubscriptions.userId, input.userId))
    .orderBy(desc(pushSubscriptions.updatedAt), desc(pushSubscriptions.id))
    .limit(PUSH_SUBSCRIPTIONS_PER_USER);
  await db.delete(pushSubscriptions).where(and(eq(pushSubscriptions.userId, input.userId), notInArray(pushSubscriptions.id, keep)));
  return { bound: true };
}

export async function readAgentNotifications(db: Db, userId: string): Promise<boolean> {
  const [row] = await db.select({ value: users.pushAgentNotifications }).from(users).where(eq(users.id, userId));
  return row?.value ?? false;
}

export async function writeAgentNotifications(db: Db, userId: string, value: boolean): Promise<void> {
  await db.update(users).set({ pushAgentNotifications: value }).where(eq(users.id, userId));
}
