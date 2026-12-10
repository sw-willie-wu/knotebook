import { vi, type Mock } from "vitest";

export const PUSH_KEY_A = "AQIDBAUGBwg";
export const PUSH_KEY_B = "CQoLDA0ODxA";

export function keyBuffer(publicKey: string): ArrayBuffer {
  const padded = publicKey.replace(/-/g, "+").replace(/_/g, "/") + "=".repeat((4 - (publicKey.length % 4)) % 4);
  const bytes = Uint8Array.from(atob(padded), (c) => c.charCodeAt(0));
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

export interface FakeSubscription {
  endpoint: string;
  options: { applicationServerKey: ArrayBuffer | null };
  toJSON: () => { endpoint: string; keys: { p256dh: string; auth: string } };
  unsubscribe: Mock<() => Promise<boolean>>;
}

export function fakeSubscription(init: { endpoint?: string; key?: string } = {}): FakeSubscription {
  const endpoint = init.endpoint ?? "https://fcm.googleapis.com/fcm/send/abc";
  return {
    endpoint,
    options: { applicationServerKey: init.key === undefined ? null : keyBuffer(init.key) },
    toJSON: () => ({ endpoint, keys: { p256dh: "p256dh-value", auth: "auth-value" } }),
    unsubscribe: vi.fn(() => Promise.resolve(true)),
  };
}

export interface FakePushOptions {
  secure?: boolean;
  permission?: NotificationPermission;
  subscription?: FakeSubscription | null;
  registration?: boolean;
}

export interface FakePush {
  state: { subscription: FakeSubscription | null; permission: NotificationPermission };
  getSubscription: Mock<() => Promise<FakeSubscription | null>>;
  subscribe: Mock<(options: { userVisibleOnly: boolean; applicationServerKey: Uint8Array }) => Promise<FakeSubscription>>;
  emitMessage: (data: unknown) => void;
  restore: () => void;
}

export function installFakePush(options: FakePushOptions = {}): FakePush {
  const state = { subscription: options.subscription ?? null, permission: options.permission ?? "default" };
  const listeners = new Set<(event: { data: unknown }) => void>();
  const getSubscription = vi.fn(() => Promise.resolve(state.subscription));
  const subscribe = vi.fn((o: { userVisibleOnly: boolean; applicationServerKey: Uint8Array }) => {
    const buffer = o.applicationServerKey.buffer.slice(o.applicationServerKey.byteOffset, o.applicationServerKey.byteOffset + o.applicationServerKey.byteLength) as ArrayBuffer;
    const sub = fakeSubscription({ endpoint: "https://fcm.googleapis.com/fcm/send/new" });
    sub.options.applicationServerKey = buffer;
    state.subscription = sub;
    return Promise.resolve(sub);
  });
  const registration = { pushManager: { getSubscription, subscribe } };
  const serviceWorker = {
    getRegistration: vi.fn(() => Promise.resolve(options.registration === false ? undefined : registration)),
    addEventListener: (type: string, fn: (event: { data: unknown }) => void) => {
      if (type === "message") listeners.add(fn);
    },
    removeEventListener: (type: string, fn: (event: { data: unknown }) => void) => {
      if (type === "message") listeners.delete(fn);
    },
  };
  Object.defineProperty(navigator, "serviceWorker", { value: serviceWorker, configurable: true });
  Object.defineProperty(window, "isSecureContext", { value: options.secure ?? true, configurable: true });
  vi.stubGlobal("PushManager", class {});
  vi.stubGlobal("Notification", {
    get permission() {
      return state.permission;
    },
  });
  return {
    state,
    getSubscription,
    subscribe,
    emitMessage: (data) => {
      for (const fn of [...listeners]) fn({ data });
    },
    restore: () => {
      Reflect.deleteProperty(navigator, "serviceWorker");
      Reflect.deleteProperty(window, "isSecureContext");
      vi.unstubAllGlobals();
    },
  };
}
