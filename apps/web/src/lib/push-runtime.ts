import { PUSH_FOCUS_RESEND_MS, toPushLocale, type PushLocale } from "@knotebook/shared";
import i18n from "@/i18n";
// Loaded here so the prompt card and the settings group, which both wait for this chunk, share one copy of the strings.
import "@/i18n/push-strings";
import { fetchPushSettings, putPushSubscription } from "@/api/push";
import { applicationServerKeyMatches, base64UrlToBytes, readPushEnabled } from "./push-device";

// The bell's prompt card reads these through loadPushRuntime(): a static import from the card would split them into a shared chunk
// whose path adds a preload entry to the entry bundle.
export {
  base64UrlToBytes,
  markPushAnswered,
  pushToggleState,
  readPushAnswered,
  readPushDeviceState,
  readPushEnabled,
  readPushEnvironment,
  writePushEnabled,
  type PushEnvironment,
} from "./push-device";
export { fetchPushSettings, usePushSettings, useUpdatePushSettings } from "@/api/push";
// Exposed here so the prompt card and the settings group don't both import push-enable statically, which would split it into a shared chunk.
export { disablePush, enablePush, shouldShowPushPrompt } from "./push-enable";

export interface PushSyncResult {
  endpoint: string | null;
  bound: boolean;
}

interface Job {
  userId: string;
  locale: PushLocale;
  waiters: { resolve: (result: PushSyncResult) => void; reject: (error: unknown) => void }[];
}

type Send = (data: string) => void;

let lastUserId: string | null = null;
let endpoint: string | null = null;
let running = false;
let queued: Job | null = null;

const sockets = new Map<Send, boolean>();
let resendTimer: ReturnType<typeof setTimeout> | undefined;

export function currentEndpoint(): string | null {
  return endpoint;
}

// Computed when sending: a value cached from an earlier event would lie after a tab switch.
function viewingNow(): boolean {
  return document.visibilityState === "visible" && document.hasFocus();
}

function reportFocus(): void {
  clearTimeout(resendTimer);
  resendTimer = undefined;
  const viewing = viewingNow();
  for (const [send, sentBefore] of sockets) {
    if (endpoint === null && !sentBefore) continue;
    send(JSON.stringify({ type: "focus", endpoint, viewing }));
    sockets.set(send, true);
  }
  if (viewing && sockets.size > 0) resendTimer = setTimeout(reportFocus, PUSH_FOCUS_RESEND_MS);
}

async function runSync(userId: string, locale: PushLocale): Promise<PushSyncResult> {
  const registration = await navigator.serviceWorker.getRegistration("/");
  let subscription = registration ? await registration.pushManager.getSubscription() : null;
  const enabled = readPushEnabled(userId) && Notification.permission === "granted";
  if (enabled) {
    const settings = await fetchPushSettings();
    if (!settings.available || settings.publicKey === null) return { endpoint: subscription?.endpoint ?? null, bound: false };
    if (subscription && !applicationServerKeyMatches(subscription, settings.publicKey)) {
      await subscription.unsubscribe();
      subscription = null;
    }
    if (!subscription && registration) {
      try {
        subscription = await registration.pushManager.subscribe({ userVisibleOnly: true, applicationServerKey: base64UrlToBytes(settings.publicKey) as BufferSource });
      } catch {
        subscription = null;
      }
    }
  }
  if (!subscription) {
    endpoint = null;
    reportFocus();
    return { endpoint: null, bound: false };
  }
  const json = subscription.toJSON();
  const keys = json.keys?.p256dh && json.keys.auth ? { p256dh: json.keys.p256dh, auth: json.keys.auth } : undefined;
  const result = await putPushSubscription({ endpoint: subscription.endpoint, keys, locale, enabled });
  endpoint = subscription.endpoint;
  reportFocus();
  return { endpoint, bound: result.bound };
}

async function start(job: Job): Promise<void> {
  running = true;
  try {
    const result = await runSync(job.userId, job.locale);
    for (const waiter of job.waiters) waiter.resolve(result);
  } catch (err) {
    for (const waiter of job.waiters) waiter.reject(err);
  } finally {
    running = false;
    const next = queued;
    queued = null;
    if (next) void start(next);
  }
}

/** Single-flight; resolves with the result of a run that started after this call. Rejects when the PUT fails. */
export function syncPush(userId: string, locale: PushLocale): Promise<PushSyncResult> {
  lastUserId = userId;
  return new Promise((resolve, reject) => {
    const waiter = { resolve, reject };
    if (!running) {
      void start({ userId, locale, waiters: [waiter] });
    } else if (queued) {
      queued.userId = userId;
      queued.locale = locale;
      queued.waiters.push(waiter);
    } else {
      queued = { userId, locale, waiters: [waiter] };
    }
  });
}

function onLanguageChanged(language: string): void {
  if (lastUserId !== null) syncPush(lastUserId, toPushLocale(language)).catch(() => {});
}

function addListeners(): void {
  i18n.on("languageChanged", onLanguageChanged);
  window.addEventListener("focus", reportFocus);
  window.addEventListener("blur", reportFocus);
  document.addEventListener("visibilitychange", reportFocus);
}

function removeListeners(): void {
  i18n.off("languageChanged", onLanguageChanged);
  window.removeEventListener("focus", reportFocus);
  window.removeEventListener("blur", reportFocus);
  document.removeEventListener("visibilitychange", reportFocus);
  clearTimeout(resendTimer);
  resendTimer = undefined;
}

export function attachSocket(send: Send, userId: string): () => void {
  if (sockets.size === 0) addListeners();
  sockets.set(send, false);
  reportFocus();
  // A new session for the same user closes the old socket; the reconnect's ready lands here and rebinds the subscription.
  syncPush(userId, toPushLocale(i18n.language)).catch(() => {});
  return () => {
    if (!sockets.delete(send)) return;
    if (sockets.size === 0) removeListeners();
  };
}
