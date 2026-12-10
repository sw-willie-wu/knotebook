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
