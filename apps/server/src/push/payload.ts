import { PUSH_PAYLOAD_MAX_BYTES, type NotificationDto, type PushLocale, type PushPayload } from "@knotebook/shared";
import { NOTIFICATION_EXCERPT_MAX } from "../notifications/queries.js";

const TEXT_MAX = 200;

function cut(value: string, max: number): string {
  const points = Array.from(value);
  return points.length <= max ? value : points.slice(0, max).join("");
}

function cutNullable(value: string | null, max: number): string | null {
  return value === null ? null : cut(value, max);
}

function shrink(dto: NotificationDto, textMax: number, excerptMax: number): NotificationDto {
  const base = { ...dto, isNew: false };
  if (base.kind === "upload_finished") {
    return { ...base, noteTitle: cutNullable(base.noteTitle, textMax), fileName: cut(base.fileName, textMax) };
  }
  const actor = {
    ...base.actor,
    avatar: null,
    handle: cut(base.actor.handle, textMax),
    displayName: cut(base.actor.displayName, textMax),
    agentLabel: cutNullable(base.actor.agentLabel, textMax),
  };
  if (base.kind === "note_shared" || base.kind === "note_access_removed") return { ...base, actor, noteTitle: cut(base.noteTitle, textMax) };
  return { ...base, actor, agentLabel: cutNullable(base.agentLabel, textMax), noteTitle: cutNullable(base.noteTitle, textMax), excerpt: cutNullable(base.excerpt, excerptMax) };
}

export function buildPushPayload(dto: NotificationDto, locale: PushLocale): string {
  let textMax = TEXT_MAX;
  let excerptMax = NOTIFICATION_EXCERPT_MAX;
  for (;;) {
    const payload: PushPayload = { v: 1, locale, notification: shrink(dto, textMax, excerptMax) };
    const json = JSON.stringify(payload);
    // Only reachable with very long handles or labels; the loop keeps the push deliverable instead of failing at the push service.
    if (Buffer.byteLength(json) <= PUSH_PAYLOAD_MAX_BYTES || (textMax === 0 && excerptMax === 0)) return json;
    textMax = Math.floor(textMax / 2);
    excerptMax = Math.floor(excerptMax / 2);
  }
}

export function buildPushSummaryPayload(count: number, locale: PushLocale): string {
  const payload: PushPayload = { v: 1, locale, count };
  return JSON.stringify(payload);
}
