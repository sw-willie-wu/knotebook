import { z } from "zod";
import type { ZodRawShape } from "zod";
import { agentLabelOfCaller } from "../auth/agent-label.js";
import { encodeCursor } from "../comments/queries.js";
import { countAgentUnread } from "../notifications/queries.js";
import type { McpToolCtx } from "./context.js";

/** Counting stops one past this, so the notice costs the same however many wait. */
export const UNREAD_NOTICE_CAP = 20;

export const UNREAD_FIELD = "unreadNotifications";

/**
 * Inside `structuredContent`, not a text item beside it: clients that have an output schema hand the model only the structured
 * result.
 */
export const unreadNotificationsSchema = z.object({
  count: z.number().int(),
  more: z.boolean(),
  since: z.string().nullable(),
  message: z.string(),
});

export type UnreadNotice = z.infer<typeof unreadNotificationsSchema>;

/** `since` is the read point, so the call returns exactly the unread ones; without one, every notification is unread and the call needs none. */
export function unreadNotice(count: number, since: string | null): UnreadNotice | null {
  if (count <= 0) return null;
  const more = count > UNREAD_NOTICE_CAP;
  const n = more ? `more than ${UNREAD_NOTICE_CAP}` : String(count);
  const call = since === null ? "Call list_notifications without since" : `Call list_notifications with since "${since}"`;
  return {
    count: Math.min(count, UNREAD_NOTICE_CAP),
    more,
    since,
    message:
      `Unread notifications for you: ${n} (mentions, or answers to your comments). ${call} to read them. ` +
      "This is about your notifications, not this tool's result; it goes away once list_notifications has gone past them.",
  };
}

/**
 * Declared loosely: the full shape in every tool's output schema would cost tools/list about 7 KB, past `N_LIST_MAX`; the
 * `message` carries what the model needs. The SDK accepts a raw shape or a Zod object; ours are all raw shapes, but both are
 * handled so a new tool can't slip past.
 */
export function withUnreadField<S>(schema: S): S {
  if (schema === undefined || schema === null) return schema;
  const field = { [UNREAD_FIELD]: z.record(z.unknown()).optional() };
  if (schema instanceof z.ZodObject) return schema.extend(field) as unknown as S;
  return { ...(schema as ZodRawShape), ...field } as unknown as S;
}

/** Null for a credential whose token row is gone, as `list_notifications` answers nothing for it. */
export async function unreadNoticeFor(ctx: Pick<McpToolCtx, "db" | "tokenId" | "userId" | "hooks">): Promise<UnreadNotice | null> {
  ctx.hooks?.beforeUnreadNotice?.();
  const label = await agentLabelOfCaller(ctx);
  if (label === null) return null;
  const { count, readUpTo } = await countAgentUnread(ctx.db, { userId: ctx.userId, agentLabel: label, cap: UNREAD_NOTICE_CAP });
  return unreadNotice(count, readUpTo === null ? null : encodeCursor(readUpTo));
}
