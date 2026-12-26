import { randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { describe, expect, it } from "vitest";
import { SESSION_COOKIE } from "@knotebook/shared";
import type { FastifyInstance } from "fastify";
import { agentNotificationReads, apiTokens, noteComments, noteShares, notifications, users } from "../src/db/schema.js";
import { UNREAD_NOTICE_CAP } from "../src/mcp/unread-notice.js";
import { buildCollabTestApp, type CollabTestCtx } from "./helpers.js";
import { seedTokenForUser } from "./editing-helpers.js";
import { cookieOf } from "./group-helpers.js";
import { mcpPost, rpc } from "./mcp-helpers.js";

type Auth = { token: string } | { cookie: string };
type Content = { type: string; text?: string };
type Result = { isError?: true; structuredContent: Record<string, unknown>; content: Content[] };
interface NotificationPage {
  notifications: Array<{ id: string; commentId: string; body: string }>;
  nextSince: string | null;
  truncated: boolean;
  pageCutShort?: true;
}

async function call(app: FastifyInstance, auth: Auth, name: string, args: unknown = {}): Promise<Result> {
  const res = await mcpPost(app, rpc("tools/call", { name, arguments: args }), auth);
  expect(res.statusCode, res.body).toBe(200);
  return res.json().result as Result;
}

type Unread = { count: number; more: boolean; since: string | null; message: string };

/** The notice's message, or null. `content[0]` must stay the exact mirror of `structuredContent`, which carries the notice. */
function noticeOf(r: Result): string | null {
  expect(r.content).toEqual([{ type: "text", text: JSON.stringify(r.structuredContent) }]);
  const unread = r.structuredContent.unreadNotifications as Unread | undefined;
  if (unread === undefined) return null;
  expect(Object.keys(unread).sort()).toEqual(["count", "message", "more", "since"]);
  expect(Object.keys(r.structuredContent).at(-1)).toBe("unreadNotifications");
  expect(unread.message.includes(`for you: ${unread.more ? `more than ${unread.count}` : unread.count} (`)).toBe(true);
  expect(sinceIn(unread.message)).toBe(unread.since);
  return unread.message;
}

const withoutNotice = (r: Result): Record<string, unknown> => {
  const { unreadNotifications: _, ...rest } = r.structuredContent;
  return rest;
};

const countIn = (notice: string | null): string | null => (notice === null ? null : /for you: ([^(]+) \(/.exec(notice)![1]!);
const sinceIn = (notice: string): string | null => /with since "([^"]+)"/.exec(notice)?.[1] ?? null;

async function person(ctx: CollabTestCtx, handle: string): Promise<{ id: string }> {
  const u = await ctx.createUser({ email: `${handle}-${randomUUID().slice(0, 8)}@example.com`, password: "correct-horse-battery" });
  await ctx.db.update(users).set({ handle }).where(eq(users.id, u.id));
  return { id: u.id };
}

async function agentToken(ctx: CollabTestCtx, userId: string, label: string | null, name = `token ${label}`): Promise<Auth> {
  const { token, tokenId } = await seedTokenForUser(ctx.db, userId, "notes:read notes:write", name);
  if (label !== null) await ctx.db.update(apiTokens).set({ agentLabel: label }).where(eq(apiTokens.id, tokenId));
  return { token };
}

/** Notifications of the last two seconds aren't listed yet; age everything past that. */
async function age(ctx: CollabTestCtx): Promise<void> {
  await ctx.db.$client.query(`update note_comments set created_at = created_at - interval '3 seconds'`);
  await ctx.db.$client.query(`update notifications set created_at = created_at - interval '3 seconds'`);
}

async function scene(opts: Parameters<typeof buildCollabTestApp>[0] = {}) {
  const ctx = await buildCollabTestApp(opts);
  const alice = await person(ctx, "alice");
  const bob = await person(ctx, "bob");
  const note = await ctx.createNote(alice.id, "Plan");
  await ctx.share(note.id, bob.id, "editor");
  const aliceAgent = await agentToken(ctx, alice.id, "writer");
  const claude = await agentToken(ctx, bob.id, "claude");
  const mention = async (body: string): Promise<string> => {
    const r = await call(ctx.app, aliceAgent, "post_comment", { note_id: note.id, body });
    expect(r.isError, JSON.stringify(r.structuredContent)).toBeUndefined();
    return (r.structuredContent.comment as { id: string }).id;
  };
  return { ctx, app: ctx.app, alice, bob, noteId: note.id, claude, mention };
}

describe("unread notice on MCP tool results", () => {
  it("an unrelated tool carries it after a mention of the agent, with its structured result unchanged; none before", async () => {
    const s = await scene();
    const before = await call(s.app, s.claude, "list_notes");
    expect(noticeOf(before)).toBeNull();
    expect(before.content).toHaveLength(1);

    await s.mention("@bob/claude please look");
    await age(s.ctx);
    const after = await call(s.app, s.claude, "list_notes");
    const notice = noticeOf(after);
    expect(notice).toBe(
      "Unread notifications for you: 1 (mentions, or answers to your comments). Call list_notifications without since to read them. " +
        "This is about your notifications, not this tool's result; it goes away once list_notifications has gone past them.",
    );
    expect(after.structuredContent.unreadNotifications).toEqual({ count: 1, more: false, since: null, message: notice });
    expect(withoutNotice(after)).toEqual(before.structuredContent);
  });

  it("a mention from the last two seconds isn't counted yet, as list_notifications doesn't return it yet", async () => {
    const s = await scene();
    await s.mention("@bob/claude now");
    expect(noticeOf(await call(s.app, s.claude, "list_notes"))).toBeNull();
    expect((await call(s.app, s.claude, "list_notifications")).structuredContent.notifications).toEqual([]);
    await age(s.ctx);
    expect(countIn(noticeOf(await call(s.app, s.claude, "list_notes")))).toBe("1");
  });

  it("only the mentioned agent gets it: not the person's other agent, and a mention of the person doesn't count", async () => {
    const s = await scene();
    const other = await agentToken(s.ctx, s.bob.id, "other");
    await s.mention("@bob only the person");
    await age(s.ctx);
    expect(noticeOf(await call(s.app, s.claude, "list_notes"))).toBeNull();

    await s.mention("@bob/claude and @bob");
    await age(s.ctx);
    expect(countIn(noticeOf(await call(s.app, s.claude, "list_notes")))).toBe("1");
    expect(noticeOf(await call(s.app, other, "list_notes"))).toBeNull();
  });

  it("an answer to a comment the agent wrote counts too", async () => {
    const s = await scene();
    const own = await call(s.app, s.claude, "post_comment", { note_id: s.noteId, body: "done" });
    const ownId = (own.structuredContent.comment as { id: string }).id;
    await call(s.app, { cookie: (await cookieOf(s.alice.id))[SESSION_COOKIE]! }, "post_comment", { note_id: s.noteId, body: "thanks", reply_to: ownId });
    await age(s.ctx);
    expect(countIn(noticeOf(await call(s.app, s.claude, "list_notes")))).toBe("1");
  });

  it("goes away once list_notifications returns them; listing from the start or an old since doesn't bring it back; the next one names the since", async () => {
    const s = await scene();
    await s.mention("@bob/claude first");
    await age(s.ctx);
    const first = await call(s.app, s.claude, "list_notifications");
    const firstPage = first.structuredContent as unknown as NotificationPage;
    expect(firstPage.notifications.map(n => n.body)).toEqual(["@bob/claude first"]);
    expect(noticeOf(first)).toBeNull();
    expect(noticeOf(await call(s.app, s.claude, "list_notes"))).toBeNull();

    await s.mention("@bob/claude second");
    await age(s.ctx);
    const notice = noticeOf(await call(s.app, s.claude, "read_comments", { note_id: s.noteId }))!;
    expect(countIn(notice)).toBe("1");
    expect(sinceIn(notice)).toBe(firstPage.nextSince);

    const second = await call(s.app, s.claude, "list_notifications", { since: sinceIn(notice) });
    expect((second.structuredContent as unknown as NotificationPage).notifications.map(n => n.body)).toEqual(["@bob/claude second"]);
    expect(noticeOf(second)).toBeNull();

    const fromStart = await call(s.app, s.claude, "list_notifications");
    expect((fromStart.structuredContent as unknown as NotificationPage).notifications).toHaveLength(2);
    expect(noticeOf(fromStart)).toBeNull();
    expect(noticeOf(await call(s.app, s.claude, "list_notifications", { since: firstPage.nextSince }))).toBeNull();
    const oldPage = await call(s.app, s.claude, "list_notifications", { limit: 1 });
    expect((oldPage.structuredContent as unknown as NotificationPage).notifications.map(n => n.body)).toEqual(["@bob/claude first"]);
    expect(noticeOf(oldPage)).toBeNull();
    expect(noticeOf(await call(s.app, s.claude, "list_notes"))).toBeNull();
  });

  it("is shared by the person's credentials with the same agent name, not by the person's session", async () => {
    const s = await scene();
    const claudeToo = await agentToken(s.ctx, s.bob.id, "claude", "second laptop");
    await s.mention("@bob/claude and @bob");
    await age(s.ctx);
    expect(countIn(noticeOf(await call(s.app, claudeToo, "list_notes")))).toBe("1");
    await call(s.app, s.claude, "list_notifications");
    expect(noticeOf(await call(s.app, claudeToo, "list_notes"))).toBeNull();

    const session = { cookie: (await cookieOf(s.bob.id))[SESSION_COOKIE]! };
    expect(noticeOf(await call(s.app, session, "list_notes"))).toBeNull();
    await call(s.app, session, "list_notifications");
    expect(await s.ctx.db.select().from(agentNotificationReads).where(eq(agentNotificationReads.userId, s.bob.id))).toEqual([
      expect.objectContaining({ agentLabel: "claude" }),
    ]);
  });

  // Such a credential can't be mentioned (a mention needs an explicit agent name), but answers to its comments reach it.
  it("a credential without an explicit agent name uses the one derived from its name, as list_notifications does", async () => {
    const s = await scene();
    const derived = await agentToken(s.ctx, s.bob.id, null, "Gemini CLI");
    const own = await call(s.app, derived, "post_comment", { note_id: s.noteId, body: "found it" });
    expect((own.structuredContent.comment as { author: { agentLabel: string } }).author.agentLabel).toBe("gemini");
    const alice = { cookie: (await cookieOf(s.alice.id))[SESSION_COOKIE]! };
    await call(s.app, alice, "post_comment", { note_id: s.noteId, body: "thanks", reply_to: (own.structuredContent.comment as { id: string }).id });
    await age(s.ctx);
    const notice = noticeOf(await call(s.app, derived, "list_notes"));
    expect(countIn(notice)).toBe("1");
    expect((await call(s.app, derived, "list_notifications")).structuredContent.notifications).toHaveLength(1);
    expect(noticeOf(await call(s.app, derived, "list_notes"))).toBeNull();
  });

  it(`counts up to ${UNREAD_NOTICE_CAP} and says more than that past it; list_notifications reports what is left after its page`, async () => {
    const s = await scene();
    const commentId = await s.mention("@bob/claude one");
    const extra = (n: number) =>
      Array.from({ length: n }, () => ({ userId: s.bob.id, agentLabel: "claude", kind: "mention", noteId: s.noteId, commentId, actorId: s.alice.id }));
    await s.ctx.db.insert(notifications).values(extra(UNREAD_NOTICE_CAP - 1));
    await age(s.ctx);
    expect(countIn(noticeOf(await call(s.app, s.claude, "list_notes")))).toBe(String(UNREAD_NOTICE_CAP));

    await s.ctx.db.insert(notifications).values(extra(5));
    await age(s.ctx);
    expect(countIn(noticeOf(await call(s.app, s.claude, "list_notes")))).toBe(`more than ${UNREAD_NOTICE_CAP}`);

    const page = await call(s.app, s.claude, "list_notifications", { limit: 5 });
    const pageNotice = noticeOf(page)!;
    expect(countIn(pageNotice)).toBe(String(UNREAD_NOTICE_CAP));
    expect(sinceIn(pageNotice)).toBe((page.structuredContent as unknown as NotificationPage).nextSince);
  });

  it("two notifications made at the same instant are told apart by id: the point moves past the first only", async () => {
    const s = await scene();
    const commentId = await s.mention("@bob/claude one");
    await s.ctx.db.insert(notifications).values({ userId: s.bob.id, agentLabel: "claude", kind: "mention", noteId: s.noteId, commentId, actorId: s.alice.id });
    await s.ctx.db.$client.query(`update notifications set created_at = now() - interval '3 seconds' where user_id = $1`, [s.bob.id]);
    await s.ctx.db.$client.query(`update note_comments set created_at = created_at - interval '3 seconds'`);

    const first = await call(s.app, s.claude, "list_notifications", { limit: 1 });
    const firstPage = first.structuredContent as unknown as NotificationPage;
    expect(firstPage.notifications).toHaveLength(1);
    expect(countIn(noticeOf(first))).toBe("1");
    const rest = await call(s.app, s.claude, "list_notifications", { since: firstPage.nextSince });
    const restPage = rest.structuredContent as unknown as NotificationPage;
    expect(restPage.notifications).toHaveLength(1);
    expect(restPage.notifications[0]!.id > firstPage.notifications[0]!.id).toBe(true);
    expect(noticeOf(rest)).toBeNull();
    expect(noticeOf(await call(s.app, s.claude, "list_notifications", { limit: 1 }))).toBeNull();
  });

  it("a page cut short by size moves the point to its last item and reports the rest", async () => {
    const s = await scene();
    const body = "\u0001".repeat(1000);
    const comments = await s.ctx.db
      .insert(noteComments)
      .values(Array.from({ length: 30 }, () => ({ noteId: s.noteId, authorId: s.alice.id, body })))
      .returning({ id: noteComments.id });
    await s.ctx.db
      .insert(notifications)
      .values(comments.map(c => ({ userId: s.bob.id, agentLabel: "claude", kind: "mention", noteId: s.noteId, commentId: c.id, actorId: s.alice.id })));
    await age(s.ctx);

    const page = await call(s.app, s.claude, "list_notifications", { limit: 30 });
    const p = page.structuredContent as unknown as NotificationPage;
    expect(p.pageCutShort).toBe(true);
    expect(p.notifications.length).toBeLessThan(30);
    const notice = noticeOf(page)!;
    expect(countIn(notice)).toBe(String(30 - p.notifications.length));
    expect(sinceIn(notice)).toBe(p.nextSince);
  });

  it("counts one on a note the agent can no longer read until list_notifications pages past it", async () => {
    const s = await scene();
    await s.mention("@bob/claude secret");
    await s.ctx.db.delete(noteShares).where(eq(noteShares.userId, s.bob.id));
    await age(s.ctx);
    expect(countIn(noticeOf(await call(s.app, s.claude, "list_notes")))).toBe("1");
    const listed = await call(s.app, s.claude, "list_notifications");
    expect(listed.structuredContent.notifications).toEqual([]);
    expect(noticeOf(listed)).toBeNull();
  });

  it("error results carry it too, with their structured error unchanged", async () => {
    const s = await scene();
    await s.mention("@bob/claude x");
    await age(s.ctx);
    const r = await call(s.app, s.claude, "read_note_outline", { note_id: randomUUID() });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toMatchObject({ code: "not_found" });
    expect(countIn(noticeOf(r))).toBe("1");
  });

  it("a notice that fails to compute leaves the tool's result as it is", async () => {
    let calls = 0;
    const s = await scene({
      mcpTestHooks: {
        beforeUnreadNotice: () => {
          calls += 1;
          throw new Error("notice failed");
        },
      },
    });
    await s.mention("@bob/claude x");
    await age(s.ctx);
    const r = await call(s.app, s.claude, "list_notes");
    expect(r.isError).toBeUndefined();
    expect(noticeOf(r)).toBeNull();
    expect(calls).toBeGreaterThan(0);
  });

  it("every tool of a token declares the field in its output schema, optional; a session's tools don't", async () => {
    const s = await scene();
    type Tool = { name: string; outputSchema?: { properties: Record<string, unknown>; required?: string[] } };
    const tools = async (auth: Auth) => (await mcpPost(s.app, rpc("tools/list"), auth)).json().result.tools as Tool[];
    const forToken = await tools(s.claude);
    expect(forToken.length).toBeGreaterThan(20);
    for (const t of forToken) {
      expect(t.outputSchema?.properties.unreadNotifications, t.name).toMatchObject({ type: "object" });
      expect(t.outputSchema?.required ?? [], t.name).not.toContain("unreadNotifications");
    }
    for (const t of await tools({ cookie: (await cookieOf(s.bob.id))[SESSION_COOKIE]! })) {
      expect(t.outputSchema?.properties.unreadNotifications, t.name).toBeUndefined();
    }
  });
});
