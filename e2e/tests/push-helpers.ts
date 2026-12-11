import { createECDH, randomBytes } from "node:crypto";
import { expect, type Browser, type BrowserContext, type Page } from "@playwright/test";
import { E2E_ORIGIN } from "../ports.js";
import { ADMIN, loginAs } from "./helpers.js";
import { RUN } from "./knowledge-helpers.js";
import { bell, popover } from "./notification-helpers.js";

export type DeliveryOutcome = "sent" | "viewing" | "gone" | "failed";
export interface Delivery {
  endpoint: string;
  notificationIds: string[];
  outcome: DeliveryOutcome;
}

interface StubKeys {
  p256dh: string;
  auth: string;
}

export function makePushKeys(): StubKeys {
  const ecdh = createECDH("prime256v1");
  ecdh.generateKeys();
  return { p256dh: ecdh.getPublicKey().toString("base64url"), auth: randomBytes(16).toString("base64url") };
}

// Headless Chromium has no push service (and reports permission "denied" before any prompt) and CI must not reach one, so permission and subscribe() are faked;
// the server runs with a transport that never touches the network.
export async function stubPushManager(context: BrowserContext, keys: StubKeys = makePushKeys()): Promise<void> {
  await context.addInitScript(
    ({ keys, run }) => {
      const STORE = "e2e-push-subscription";
      const read = (): { endpoint: string; key: number[] } | null => {
        const raw = localStorage.getItem(STORE);
        return raw === null ? null : (JSON.parse(raw) as { endpoint: string; key: number[] });
      };
      const build = (saved: { endpoint: string; key: number[] }) => ({
        endpoint: saved.endpoint,
        expirationTime: null,
        options: { applicationServerKey: new Uint8Array(saved.key).buffer },
        toJSON: () => ({ endpoint: saved.endpoint, expirationTime: null, keys }),
        unsubscribe: async () => {
          localStorage.removeItem(STORE);
          return true;
        },
      });
      const PERMISSION = "e2e-notification-permission";
      Object.defineProperty(Notification, "permission", { configurable: true, get: () => (localStorage.getItem(PERMISSION) ?? "default") as NotificationPermission });
      Notification.requestPermission = async () => {
        localStorage.setItem(PERMISSION, "granted");
        return "granted";
      };
      PushManager.prototype.getSubscription = async () => {
        const saved = read();
        return saved === null ? null : (build(saved) as unknown as PushSubscription);
      };
      PushManager.prototype.subscribe = async (options?: PushSubscriptionOptionsInit) => {
        const existing = read();
        if (existing !== null) return build(existing) as unknown as PushSubscription;
        const key = options?.applicationServerKey;
        const bytes = key instanceof ArrayBuffer ? new Uint8Array(key) : key ? new Uint8Array((key as ArrayBufferView).buffer) : new Uint8Array();
        const saved = { endpoint: `https://fcm.googleapis.com/fcm/send/e2e-${run}-${crypto.randomUUID()}`, key: Array.from(bytes) };
        localStorage.setItem(STORE, JSON.stringify(saved));
        return build(saved) as unknown as PushSubscription;
      };
    },
    { keys, run: RUN },
  );
}

/** A separate context signed in as the site admin: the delivery log is an admin-only test route. */
export async function openAdmin(browser: Browser): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext();
  const page = await context.newPage();
  await loginAs(page, ADMIN.email, ADMIN.password);
  return { context, page };
}

export async function deliveriesFor(adminPage: Page, endpoint: string): Promise<Delivery[]> {
  const res = await adminPage.request.get(`/api/admin/test/push-deliveries?endpoint=${encodeURIComponent(endpoint)}`, { headers: { Origin: E2E_ORIGIN } });
  expect(res.status(), await res.text()).toBe(200);
  return ((await res.json()) as { deliveries: Delivery[] }).deliveries;
}

export const isSubscriptionPut = (res: { url(): string; request(): { method(): string } }) =>
  res.url().endsWith("/api/push/subscription") && res.request().method() === "PUT";

/** Opens the bell, answers the card with Turn on, and resolves with the endpoint the server bound to this session. */
export async function enableFromBell(page: Page): Promise<string> {
  await bell(page).click();
  const turnOn = popover(page).getByRole("button", { name: "Turn on" });
  await expect(turnOn).toBeVisible({ timeout: 15_000 });
  const bound = page.waitForResponse(async (res) => isSubscriptionPut(res) && res.status() === 200 && ((await res.json()) as { bound: boolean }).bound === true);
  await turnOn.click();
  const res = await bound;
  const endpoint = (res.request().postDataJSON() as { endpoint: string }).endpoint;
  await expect(popover(page).getByRole("button", { name: "Turn on" })).toHaveCount(0);
  await page.keyboard.press("Escape");
  await expect(popover(page)).toHaveCount(0);
  return endpoint;
}

export async function handleOf(page: Page): Promise<string> {
  const res = await page.request.get("/api/auth/me");
  expect(res.status()).toBe(200);
  return ((await res.json()) as { handle: string }).handle;
}

/** Resolves with the id of the notification the mention created for the recipient. */
export async function mention(author: Page, recipient: Page, noteId: string, handle: string): Promise<string> {
  const res = await author.request.post(`/api/notes/${noteId}/comments`, { data: { body: `@${handle} hi` } });
  expect(res.status(), await res.text()).toBe(201);
  const commentId = ((await res.json()) as { id: string }).id;
  let found = "";
  await expect
    .poll(async () => {
      const list = (await (await recipient.request.get("/api/notifications")).json()) as { notifications: { id: string; commentId?: string | null }[] };
      found = list.notifications.find((n) => n.commentId === commentId)?.id ?? "";
      return found;
    })
    .not.toBe("");
  return found;
}

export async function outcomesFor(adminPage: Page, endpoint: string, notificationId: string): Promise<DeliveryOutcome[]> {
  return (await deliveriesFor(adminPage, endpoint)).filter((d) => d.notificationIds.includes(notificationId)).map((d) => d.outcome);
}

/** The server counts a tab as watching only while it reports a visible, focused document. */
export async function loseFocus(page: Page): Promise<void> {
  await page.evaluate(() => {
    document.hasFocus = () => false;
    window.dispatchEvent(new Event("blur"));
  });
}
