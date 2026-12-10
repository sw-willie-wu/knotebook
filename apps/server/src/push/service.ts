import { and, eq, gt, isNull, sql } from "drizzle-orm";
import webpush from "web-push";
import type { NotificationDto, PushLocale } from "@knotebook/shared";
import type { AppConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { pushSubscriptions, sessions, users } from "../db/schema.js";
import { errorSummaryFields } from "../lib/redact-db-error.js";
import type { CreatedNotification, PushSink } from "../notifications/created.js";
import { listNotifications } from "../notifications/queries.js";
import { PUSH_SEND_CONCURRENCY, PUSH_TTL_SECONDS } from "./constants.js";
import { isAllowedPushEndpoint } from "./endpoint.js";
import { buildPushPayload, buildPushSummaryPayload } from "./payload.js";
import type { PushDelivery, PushDeliveryLog, PushTransport } from "./transport.js";
import { loadOrCreateVapidKeys, vapidSubject } from "./vapid.js";
import type { ViewingLookup } from "./viewing.js";

export interface PushServiceDeps {
  db: Db;
  config: Pick<AppConfig, "publicUrl">;
  endpointAllowed?: (endpoint: string) => boolean;
  viewing: ViewingLookup;
  transport: PushTransport;
  log: { warn(obj: object, msg: string): void };
  deliveries?: PushDeliveryLog;
  ttlSeconds?: number;
  concurrency?: number;
}

export interface PushService extends PushSink {
  endpointAllowed(endpoint: string): boolean;
  publicKey(): Promise<string>;
  dispatch(created: readonly CreatedNotification[]): Promise<void>;
  readonly deliveries?: PushDeliveryLog;
}

interface Target {
  id: string;
  endpoint: string;
  p256dh: string;
  auth: string;
  locale: PushLocale;
}

function hostOf(endpoint: string): string | null {
  try {
    return new URL(endpoint).host;
  } catch {
    return null;
  }
}

// fetch derives Content-Length from the body, so the header web-push computes is dropped.
function transportHeaders(headers: object): Record<string, string> {
  return Object.fromEntries(Object.entries(headers).filter(([name]) => name.toLowerCase() !== "content-length").map(([name, value]) => [name, String(value)]));
}

async function runLimited(tasks: Array<() => Promise<void>>, limit: number): Promise<void> {
  let next = 0;
  const worker = async (): Promise<void> => {
    while (next < tasks.length) await tasks[next++]!();
  };
  await Promise.all(Array.from({ length: Math.min(limit, tasks.length) }, worker));
}

export function createPushService(deps: PushServiceDeps): PushService {
  // loadOrCreateVapidKeys generates a pair and writes on every call, so it runs once per process.
  let keys: ReturnType<typeof loadOrCreateVapidKeys> | null = null;
  const loadKeys = () => (keys ??= loadOrCreateVapidKeys(deps.db));
  const ttl = deps.ttlSeconds ?? PUSH_TTL_SECONDS;
  const concurrency = deps.concurrency ?? PUSH_SEND_CONCURRENCY;

  async function deliver(target: Target, userId: string, notificationIds: string[], payload: string): Promise<void> {
    const record = (outcome: PushDelivery["outcome"]) => deps.deliveries?.add({ endpoint: target.endpoint, notificationIds, outcome });
    if (deps.viewing.isViewing(target.endpoint, userId)) {
      record("viewing");
      return;
    }
    let status: number | undefined;
    try {
      const vapid = await loadKeys();
      const details = webpush.generateRequestDetails({ endpoint: target.endpoint, keys: { p256dh: target.p256dh, auth: target.auth } }, payload, {
        vapidDetails: { subject: vapidSubject(deps.config.publicUrl), publicKey: vapid.publicKey, privateKey: vapid.privateKey },
        TTL: ttl,
        contentEncoding: "aes128gcm",
        urgency: "normal",
      });
      ({ status } = await deps.transport({
        endpoint: details.endpoint,
        method: details.method,
        headers: transportHeaders(details.headers),
        body: details.body as Buffer,
      }));
    } catch (err) {
      deps.log.warn({ pushHost: hostOf(target.endpoint), err: errorSummaryFields(err) }, "Push delivery failed");
      record("failed");
      return;
    }
    if (status >= 200 && status < 300) {
      record("sent");
    } else if (status === 404 || status === 410) {
      await deps.db.delete(pushSubscriptions).where(and(eq(pushSubscriptions.id, target.id), eq(pushSubscriptions.endpoint, target.endpoint)));
      record("gone");
    } else {
      deps.log.warn({ status, pushHost: hostOf(target.endpoint) }, "Push delivery failed");
      record("failed");
    }
  }

  async function planFor(userId: string, rows: CreatedNotification[]): Promise<Array<() => Promise<void>>> {
    const [owner] = await deps.db.select({ agents: users.pushAgentNotifications }).from(users).where(eq(users.id, userId));
    const wanted = rows.some(r => r.agentLabel !== null) && owner?.agents !== true ? rows.filter(r => r.agentLabel === null) : rows;
    if (wanted.length === 0) return [];
    const wantedIds = wanted.map(r => r.id);
    const { notifications } = await listNotifications(deps.db, { userId, before: null, limit: wantedIds.length, ids: wantedIds });
    if (notifications.length === 0) return [];
    const targets = await deps.db
      .select({ id: pushSubscriptions.id, endpoint: pushSubscriptions.endpoint, p256dh: pushSubscriptions.p256dh, auth: pushSubscriptions.auth, locale: pushSubscriptions.locale })
      .from(pushSubscriptions)
      .innerJoin(sessions, and(eq(sessions.id, pushSubscriptions.sessionId), gt(sessions.expiresAt, sql`now()`)))
      .innerJoin(users, and(eq(users.id, pushSubscriptions.userId), isNull(users.disabledAt)))
      .where(eq(pushSubscriptions.userId, userId));
    const dtoIds = notifications.map((n: NotificationDto) => n.id);
    return targets.map(t => {
      const target = t as Target;
      const payload = notifications.length === 1 ? buildPushPayload(notifications[0]!, target.locale) : buildPushSummaryPayload(notifications.length, target.locale);
      return () => deliver(target, userId, dtoIds, payload);
    });
  }

  async function dispatch(created: readonly CreatedNotification[]): Promise<void> {
    const byUser = new Map<string, CreatedNotification[]>();
    for (const row of created) {
      const list = byUser.get(row.userId);
      if (list === undefined) byUser.set(row.userId, [row]);
      else list.push(row);
    }
    const tasks: Array<() => Promise<void>> = [];
    for (const [userId, rows] of byUser) {
      try {
        tasks.push(...(await planFor(userId, rows)));
      } catch (err) {
        deps.log.warn({ err: errorSummaryFields(err) }, "Push planning failed");
      }
    }
    await runLimited(
      tasks.map(task => async () => {
        try {
          await task();
        } catch (err) {
          deps.log.warn({ err: errorSummaryFields(err) }, "Push delivery failed");
        }
      }),
      concurrency,
    );
  }

  return {
    endpointAllowed: deps.endpointAllowed ?? isAllowedPushEndpoint,
    async publicKey() {
      try {
        return (await loadKeys()).publicKey;
      } catch (err) {
        keys = null;
        throw err;
      }
    },
    dispatch,
    send(created) {
      dispatch(created).catch((err: unknown) => deps.log.warn({ err: errorSummaryFields(err) }, "Push dispatch failed"));
    },
    deliveries: deps.deliveries,
  };
}
