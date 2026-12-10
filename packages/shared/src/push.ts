import type { NotificationDto } from "./comments.js";

export const PUSH_LOCALES = ["en", "zh-TW"] as const;
export type PushLocale = (typeof PUSH_LOCALES)[number];

export const PUSH_ENDPOINT_MAX_LENGTH = 2048;
export const PUSH_SUBSCRIPTIONS_PER_USER = 20;
export const PUSH_FOCUS_RESEND_MS = 12_000;
export const PUSH_VIEWING_TTL_MS = 30_000;
export const PUSH_PAYLOAD_MAX_BYTES = 3000;
export const PUSH_SW_OPEN_MESSAGE = "knotebook:open-notification";

export interface PushSettingsDto {
  available: boolean;
  publicKey: string | null;
  agentNotifications: boolean;
}

export interface PushSubscriptionInput {
  endpoint: string;
  keys?: { p256dh: string; auth: string };
  locale: PushLocale;
  enabled: boolean;
}

export interface PushSubscriptionResultDto {
  bound: boolean;
}

export type PushPayload =
  | { v: 1; locale: PushLocale; notification: NotificationDto }
  // Several notifications from one write to the same recipient collapse into one push (count >= 2).
  | { v: 1; locale: PushLocale; count: number };

export type NotificationSocketServerMessage = { type: "notification" } | { type: "ready" };

export interface NotificationFocusReport {
  type: "focus";
  endpoint: string | null;
  viewing: boolean;
}

export function toPushLocale(language: string): PushLocale {
  return language.toLowerCase().startsWith("zh") ? "zh-TW" : "en";
}
