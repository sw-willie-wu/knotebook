import { PUSH_SW_OPEN_MESSAGE, type NotificationDto, type PushLocale, type PushPayload } from "@knotebook/shared";
import notificationsEn from "@/i18n/notifications.en.json";
import notificationsZhTW from "@/i18n/notifications.zh-TW.json";
import pushEn from "@/i18n/push.en.json";
import pushZhTW from "@/i18n/push.zh-TW.json";
import { notificationTarget } from "@/lib/notification-target";
import { clickUrl, pickClient } from "./click";
import { notificationContent, summaryContent, type PushStrings } from "./notification-content";
import type { ServiceWorkerScope } from "./sw-env";

const scope = self as unknown as ServiceWorkerScope;

const STRINGS: Record<PushLocale, PushStrings> = {
  en: { notifications: notificationsEn.notifications, sw: pushEn.push.sw },
  "zh-TW": { notifications: notificationsZhTW.notifications, sw: pushZhTW.push.sw },
};

const ICON = "/icon-192.png";

function parse(raw: string | undefined): PushPayload | null {
  try {
    const value = JSON.parse(raw ?? "") as Partial<PushPayload> | null;
    return value !== null && typeof value === "object" && value.v === 1 ? (value as PushPayload) : null;
  } catch {
    return null;
  }
}

function show(title: string, body: string, tag: string, url: string): Promise<void> {
  return scope.registration.showNotification(title, { body, tag, icon: ICON, data: { url } });
}

scope.addEventListener("install", () => {
  void scope.skipWaiting();
});

scope.addEventListener("activate", (event) => {
  event.waitUntil(scope.clients.claim());
});

// Every push is shown: a push that arrives without a visible notification gets the subscription revoked by the browser.
// A payload this worker can't read (a newer server's shape) still produces the generic notification.
function present(raw: string | undefined): Promise<void> {
  try {
    const payload = parse(raw);
    if (payload !== null) {
      const strings = STRINGS[payload.locale] ?? STRINGS.en;
      if ("count" in payload) {
        const { title, body } = summaryContent(payload.count, strings);
        return show(title, body, `summary-${Date.now()}`, "/");
      }
      const n: NotificationDto = payload.notification;
      const { title, body } = notificationContent(n, strings);
      return show(title, body, n.id, notificationTarget(n) ?? "/");
    }
  } catch {
    // Falls through to the generic notification.
  }
  return show(STRINGS.en.sw.appName, "", `unknown-${Date.now()}`, "/");
}

scope.addEventListener("push", (event) => {
  event.waitUntil(present(event.data?.text()));
});

scope.addEventListener("notificationclick", (event) => {
  event.notification.close();
  const url = clickUrl(event.notification.data);
  event.waitUntil(
    scope.clients.matchAll({ type: "window", includeUncontrolled: true }).then(async (clients) => {
      const index = pickClient(clients, scope.location.origin);
      if (index === null) {
        await scope.clients.openWindow(url);
        return;
      }
      const client = clients[index]!;
      await client.focus();
      client.postMessage({ type: PUSH_SW_OPEN_MESSAGE, url });
    }),
  );
});
