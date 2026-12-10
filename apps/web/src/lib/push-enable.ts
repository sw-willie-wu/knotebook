import type { PushLocale } from "@knotebook/shared";
import type { PushEnvironment } from "./push-device";

// Not push-entry's loader: a symbol the lazy chunk takes from the entry adds an export to the entry bundle.
export const loadPushRuntime = () => import("./push-runtime");

export function shouldShowPushPrompt(input: {
  env: PushEnvironment;
  permission: NotificationPermission;
  answered: boolean;
  available: boolean | undefined;
}): boolean {
  const { env } = input;
  return env.secure && !env.iosNotStandalone && env.supported && input.permission === "default" && !input.answered && input.available === true;
}

async function subscribeThisDevice(userId: string, locale: PushLocale): Promise<boolean> {
  const runtime = await loadPushRuntime();
  await navigator.serviceWorker.register("/sw.js", { scope: "/" });
  const registration = await navigator.serviceWorker.ready;
  const settings = await runtime.fetchPushSettings();
  if (!settings.available || settings.publicKey === null) return false;
  await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: runtime.base64UrlToBytes(settings.publicKey) as BufferSource });
  runtime.writePushEnabled(userId, true);
  // Through the runtime so the new endpoint reaches attached sockets and a sync already in flight can't overwrite it.
  return (await runtime.syncPush(userId, locale)).bound;
}

/** Call with the promise from Notification.requestPermission(), started synchronously in the click handler. */
export async function enablePush(userId: string, locale: PushLocale, permission: Promise<NotificationPermission>): Promise<"enabled" | "denied" | "failed"> {
  try {
    if ((await permission) !== "granted") return "denied";
    if (await subscribeThisDevice(userId, locale)) return "enabled";
  } catch {}
  try {
    const runtime = await loadPushRuntime();
    runtime.writePushEnabled(userId, false);
    // Deletes a row that may already be bound.
    await runtime.syncPush(userId, locale);
  } catch {
    // The rollback is best effort; the next sync retries it.
  }
  return "failed";
}

export async function disablePush(userId: string, locale: PushLocale): Promise<void> {
  const runtime = await loadPushRuntime();
  runtime.writePushEnabled(userId, false);
  await runtime.syncPush(userId, locale);
  const registration = await navigator.serviceWorker.getRegistration("/");
  const subscription = registration ? await registration.pushManager.getSubscription() : null;
  await subscription?.unsubscribe();
  await runtime.syncPush(userId, locale);
}
