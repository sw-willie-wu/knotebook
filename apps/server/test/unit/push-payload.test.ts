import { describe, expect, it } from "vitest";
import { PUSH_PAYLOAD_MAX_BYTES, type CommentNotificationDto, type NotificationDto, type PushPayload } from "@knotebook/shared";
import { buildPushPayload, buildPushSummaryPayload } from "../../src/push/payload.js";

const actor = { userId: "u", handle: "alice", displayName: "Alice", avatar: { id: "5b3c3a52-0000-4000-8000-000000000000", v: 3 }, agentLabel: null };

const comment = (over: Partial<CommentNotificationDto> = {}): NotificationDto => ({
  id: "n1",
  kind: "mention",
  agentLabel: null,
  actor,
  createdAt: "2026-01-01T00:00:00.000Z",
  canOpen: true,
  noteId: "note",
  noteTitle: "Plan",
  commentId: "c1",
  excerpt: "hello",
  isNew: true,
  ...over,
});

const parse = (json: string) => JSON.parse(json) as Extract<PushPayload, { notification: unknown }>;

describe("buildPushPayload", () => {
  it("clears the avatar and the new marker and keeps the locale", () => {
    const out = parse(buildPushPayload(comment(), "zh-TW"));
    expect(out.v).toBe(1);
    expect(out.locale).toBe("zh-TW");
    expect(out.notification).toMatchObject({ id: "n1", isNew: false, actor: { avatar: null, handle: "alice" } });
  });

  it("stays within the byte limit for the longest comment, access and upload notifications", () => {
    const emoji = (n: number) => "😀".repeat(n);
    const longActor = { ...actor, handle: "h".repeat(200), displayName: emoji(200), agentLabel: emoji(200) };
    const cases: NotificationDto[] = [
      comment({ noteTitle: emoji(200), excerpt: emoji(120), actor: longActor, agentLabel: emoji(200) }),
      { id: "n2", kind: "note_access_removed", actor: longActor, createdAt: "2026-01-01T00:00:00.000Z", canOpen: false, noteId: null, noteTitle: emoji(500), reason: "unshared", isNew: false },
      { id: "n3", kind: "upload_finished", createdAt: "2026-01-01T00:00:00.000Z", canOpen: true, noteId: "n", noteTitle: emoji(500), blockId: "b", fileName: emoji(500), isNew: true },
    ];
    for (const dto of cases) {
      expect(Buffer.byteLength(buildPushPayload(dto, "en"))).toBeLessThanOrEqual(PUSH_PAYLOAD_MAX_BYTES);
    }
  });

  it("truncates by code point without splitting a surrogate pair", () => {
    const out = parse(buildPushPayload(comment({ noteTitle: "😀".repeat(300) }), "en"));
    const title = (out.notification as { noteTitle: string }).noteTitle;
    expect(Array.from(title)).toHaveLength(200);
    expect(title).toBe("😀".repeat(200));
  });

  it("builds the summary payload", () => {
    expect(JSON.parse(buildPushSummaryPayload(3, "zh-TW"))).toEqual({ v: 1, locale: "zh-TW", count: 3 });
  });
});
