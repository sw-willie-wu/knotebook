import { asc, inArray } from "drizzle-orm";
import type { Pool } from "pg";
import type { Db } from "../src/db/index.js";
import { notifications } from "../src/db/schema.js";
import { recipientIds } from "../src/notifications/created.js";
import type { NotificationHub } from "../src/notifications/hub.js";

/** A hub that records each ping's user ids, sorted, so expectations don't depend on random id order; a ping with no recipients is not recorded. */
export function recordingHub(): { hub: NotificationHub; calls: string[][] } {
  const calls: string[][] = [];
  const ping = (userIds: readonly string[]): void => {
    const ids = [...new Set(userIds)].sort();
    if (ids.length > 0) calls.push(ids);
  };
  const hub: NotificationHub = {
    notify: ping,
    notifyCreated: (created, alsoRefresh = []) => ping([...recipientIds(created), ...alsoRefresh]),
    handleUpgrade: () => {},
    reverify: () => {},
    close: () => Promise.resolve(),
  };
  return { hub, calls };
}

/** Makes every later insert into `notifications` fail; the test database is per test, so nothing needs undoing. */
export async function failNotificationInserts(pool: Pool): Promise<void> {
  await pool.query(`
    create function fail_notification_insert() returns trigger language plpgsql as $$ begin raise exception 'notification insert failed'; end $$;
    create trigger fail_notification_insert before insert on notifications for each row execute function fail_notification_insert();
  `);
}

/** Only the share and access-removed rows, ordered by recipient then note. */
export async function accessRowsOf(db: Db) {
  return db
    .select({
      kind: notifications.kind,
      userId: notifications.userId,
      noteId: notifications.noteId,
      actorId: notifications.actorId,
      actorAgentLabel: notifications.actorAgentLabel,
      noteTitle: notifications.noteTitle,
      reason: notifications.reason,
    })
    .from(notifications)
    .where(inArray(notifications.kind, ["note_shared", "note_access_removed"]))
    .orderBy(asc(notifications.userId), asc(notifications.noteId));
}
