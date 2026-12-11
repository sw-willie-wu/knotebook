export const pushEnabledKey = (userId: string) => `knotebook:push-enabled:${userId}`;
export const pushAnsweredKey = (userId: string) => `knotebook:push-answered:${userId}`;

function read(key: string): boolean {
  try {
    return localStorage.getItem(key) === "1";
  } catch {
    return false;
  }
}

function write(key: string, on: boolean): void {
  try {
    if (on) localStorage.setItem(key, "1");
    else localStorage.removeItem(key);
  } catch {
    // Private mode or a full quota: the choice just isn't remembered.
  }
}

export const readPushEnabled = (userId: string) => read(pushEnabledKey(userId));
export const writePushEnabled = (userId: string, on: boolean) => write(pushEnabledKey(userId), on);
export const readPushAnswered = (userId: string) => read(pushAnsweredKey(userId));
export const markPushAnswered = (userId: string) => write(pushAnsweredKey(userId), true);

export interface PushEnvironment {
  secure: boolean;
  iosNotStandalone: boolean;
  supported: boolean;
}

export function readPushEnvironment(): PushEnvironment {
  const ua = navigator.userAgent;
  // iPadOS reports a desktop Mac user agent.
  const ios = /iPhone|iPad|iPod/.test(ua) || (navigator.platform === "MacIntel" && navigator.maxTouchPoints > 1);
  const standalone =
    (typeof matchMedia === "function" && matchMedia("(display-mode: standalone)").matches) ||
    (navigator as Navigator & { standalone?: boolean }).standalone === true;
  return {
    secure: window.isSecureContext === true,
    iosNotStandalone: ios && !standalone,
    supported: "serviceWorker" in navigator && typeof PushManager !== "undefined" && typeof Notification !== "undefined",
  };
}

export function base64UrlToBytes(value: string): Uint8Array {
  const padded = value.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (value.length % 4)) % 4);
  return Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
}

export function applicationServerKeyMatches(sub: PushSubscription, publicKey: string): boolean {
  const current = sub.options.applicationServerKey;
  if (current === null) return false;
  const a = new Uint8Array(current);
  const b = base64UrlToBytes(publicKey);
  return a.length === b.length && a.every((byte, i) => byte === b[i]);
}

export type PushToggleReason = "needsHttps" | "addToHomeScreen" | "unsupported" | "serverOff" | "denied" | "needsReenable" | null;

export function pushToggleState(input: {
  env: PushEnvironment;
  available: boolean;
  permission: NotificationPermission;
  enabledLocal: boolean;
  hasSubscription: boolean;
}): { checked: boolean; disabled: boolean; reason: PushToggleReason } {
  const { env } = input;
  // The order matters: an iPhone over http reports no PushManager, and "add to Home Screen" would not help there.
  if (!env.secure) return { checked: false, disabled: true, reason: "needsHttps" };
  if (env.iosNotStandalone) return { checked: false, disabled: true, reason: "addToHomeScreen" };
  if (!env.supported) return { checked: false, disabled: true, reason: "unsupported" };
  if (!input.available) return { checked: false, disabled: true, reason: "serverOff" };
  if (input.permission === "denied") return { checked: false, disabled: true, reason: "denied" };
  if (input.enabledLocal && !input.hasSubscription) return { checked: false, disabled: false, reason: "needsReenable" };
  return { checked: input.enabledLocal && input.hasSubscription, disabled: false, reason: null };
}

export async function readPushDeviceState(): Promise<{ permission: NotificationPermission; hasSubscription: boolean }> {
  if (typeof Notification === "undefined") return { permission: "denied", hasSubscription: false };
  try {
    const registration = await navigator.serviceWorker.getRegistration("/");
    const subscription = registration ? await registration.pushManager.getSubscription() : null;
    return { permission: Notification.permission, hasSubscription: subscription !== null };
  } catch {
    return { permission: Notification.permission, hasSubscription: false };
  }
}
