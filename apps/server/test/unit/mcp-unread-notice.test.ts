import { describe, expect, it } from "vitest";
import { z } from "zod";
import type { FastifyBaseLogger } from "fastify";
import { CallToolResultSchema, type CallToolResult } from "@modelcontextprotocol/sdk/types.js";
import { runTool, toolError, toolResult, toolResultWithImage } from "../../src/mcp/tool-result.js";
import { UNREAD_NOTICE_CAP, unreadNotice, unreadNotificationsSchema, withUnreadField, type UnreadNotice } from "../../src/mcp/unread-notice.js";
import { wireCost } from "../../src/mcp/wire-budget.js";
import { listNotesOutput } from "../../src/mcp/tools/list-notes.js";

function fakeLog() {
  const warned: object[] = [];
  const errors: object[] = [];
  const log = { warn: (obj: object) => void warned.push(obj), error: (obj: object) => void errors.push(obj) } as unknown as FastifyBaseLogger;
  return { log, warned, errors };
}

const NOTICE: UnreadNotice = unreadNotice(3, "eyJhIjoxfQ")!;

describe("unreadNotice", () => {
  it("is null when nothing is unread", () => {
    expect(unreadNotice(0, null)).toBeNull();
    expect(unreadNotice(0, "abc")).toBeNull();
  });

  it("counts the notifications and names the since to pass, in the fields and the message", () => {
    expect(NOTICE).toEqual({
      count: 3,
      more: false,
      since: "eyJhIjoxfQ",
      message:
        'Unread notifications for you: 3 (mentions, or answers to your comments). Call list_notifications with since "eyJhIjoxfQ" to read them. ' +
        "This is about your notifications, not this tool's result; it goes away once list_notifications has gone past them.",
    });
    expect(unreadNotificationsSchema.strict().safeParse(NOTICE).success).toBe(true);
  });

  it("without a read point, it asks for a call without since", () => {
    const n = unreadNotice(1, null)!;
    expect(n.since).toBeNull();
    expect(n.message).toContain("for you: 1 ");
    expect(n.message).toContain("Call list_notifications without since to read them.");
  });

  it("says more than the cap past it, and the exact number at it", () => {
    expect(unreadNotice(UNREAD_NOTICE_CAP, null)).toMatchObject({ count: UNREAD_NOTICE_CAP, more: false });
    const over = unreadNotice(UNREAD_NOTICE_CAP + 1, null)!;
    expect(over).toMatchObject({ count: UNREAD_NOTICE_CAP, more: true });
    expect(over.message).toContain(`for you: more than ${UNREAD_NOTICE_CAP} (`);
  });

  it("costs well under the envelope room the list budgets leave, with the longest cursor", () => {
    const since = "x".repeat(200);
    expect(wireCost({ unreadNotifications: unreadNotice(UNREAD_NOTICE_CAP + 1, since) })).toBeLessThan(2048);
  });
});

describe("withUnreadField", () => {
  it("adds an optional field to a raw shape or a Zod object, so results with and without it both pass", () => {
    const raw = z.object(withUnreadField(listNotesOutput)).strict();
    const base = { notes: [], nextCursor: null };
    expect(raw.safeParse(base).success).toBe(true);
    expect(raw.safeParse({ ...base, unreadNotifications: NOTICE }).success).toBe(true);
    expect(raw.safeParse({ ...base, unreadNotifications: "x" }).success).toBe(false);
    const obj = withUnreadField(z.object({ a: z.number() }).strict());
    expect(obj.safeParse({ a: 1, unreadNotifications: NOTICE }).success).toBe(true);
    expect(withUnreadField(undefined)).toBeUndefined();
  });
});

describe("runTool with an unread notice", () => {
  it("adds the field last in structuredContent and keeps content[0] its exact mirror", async () => {
    const { log } = fakeLog();
    const payload = { notes: [{ id: "n" }], nextCursor: null };
    const out = await runTool("list_notes", { log, unreadNotice: async () => NOTICE }, async () => toolResult(payload));
    expect(out.structuredContent).toEqual({ ...payload, unreadNotifications: NOTICE });
    expect(Object.keys(out.structuredContent!).at(-1)).toBe("unreadNotifications");
    expect(out.content).toEqual([{ type: "text", text: JSON.stringify(out.structuredContent) }]);
    expect(CallToolResultSchema.safeParse(out).success).toBe(true);
  });

  it("keeps an image block after the mirror, and goes into error results, the catch-all internal one too", async () => {
    const { log } = fakeLog();
    const img = await runTool("read_note_image", { log, unreadNotice: async () => NOTICE }, async () => toolResultWithImage({ a: 1 }, { data: "AQID", mimeType: "image/png" }));
    expect(img.content.map(c => c.type)).toEqual(["text", "image"]);
    expect(img.content[0]).toEqual({ type: "text", text: JSON.stringify({ a: 1, unreadNotifications: NOTICE }) });

    const refused = await runTool("list_notes", { log, unreadNotice: async () => NOTICE }, async () => toolError("not_found", "gone"));
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toEqual({ code: "not_found", message: "gone", unreadNotifications: NOTICE });
    expect(refused.content).toEqual([{ type: "text", text: JSON.stringify(refused.structuredContent) }]);

    const thrown = await runTool("list_notes", { log, unreadNotice: async () => NOTICE }, async () => {
      throw new Error("boom");
    });
    expect(thrown.structuredContent).toMatchObject({ code: "internal", unreadNotifications: NOTICE });
  });

  it("a result without structuredContent gets the message as a last text item", async () => {
    const { log } = fakeLog();
    const out = await runTool("x", { log, unreadNotice: async () => NOTICE }, async (): Promise<CallToolResult> => ({ content: [{ type: "text", text: "plain" }] }));
    expect(out.content).toEqual([{ type: "text", text: "plain" }, { type: "text", text: NOTICE.message }]);
    expect(out.structuredContent).toBeUndefined();
  });

  it("adds nothing when the notice is null or there is no notice function", async () => {
    const { log } = fakeLog();
    const a = await runTool("list_notes", { log, unreadNotice: async () => null }, async () => toolResult({ a: 1 }));
    expect(a.structuredContent).toEqual({ a: 1 });
    expect(a.content).toHaveLength(1);
    expect((await runTool("list_notes", { log }, async () => toolResult({ a: 1 }))).structuredContent).toEqual({ a: 1 });
  });

  it("a notice that fails is logged and left out; the tool's own result comes back unchanged", async () => {
    const { log, warned, errors } = fakeLog();
    const out = await runTool("list_notes", { log, unreadNotice: async () => { throw new Error("db down"); } }, async () => toolResult({ a: 1 }));
    expect(out.isError).toBeUndefined();
    expect(out.structuredContent).toEqual({ a: 1 });
    expect(out.content).toEqual([{ type: "text", text: JSON.stringify({ a: 1 }) }]);
    expect(warned).toHaveLength(1);
    expect(warned[0]).toMatchObject({ tool: "list_notes" });
    expect(errors).toEqual([]);
  });

  it("runs after the tool, so it sees what the tool changed", async () => {
    const { log } = fakeLog();
    const order: string[] = [];
    await runTool("list_notifications", { log, unreadNotice: async () => (order.push("notice"), null) }, async () => (order.push("tool"), toolResult({})));
    expect(order).toEqual(["tool", "notice"]);
  });
});
