import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { describe, expect, it } from "vitest";
import { TRANSFER_INVALID_MESSAGE, TRANSFER_PAT_MESSAGE, TRANSFER_PURPOSE_MESSAGE } from "../src/auth/transfer-auth.js";
import { TRANSFER_TOKENS_SPACE_ITEM_FK } from "../src/auth/transfer-token.js";
import type { Db } from "../src/db/index.js";
import { pgErrorSummary } from "../src/db/pg-errors.js";
import { groupMembers, noteReferences, notes, spaceItems } from "../src/db/schema.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { uploadFilePath } from "../src/uploads/service.js";
import { seedTokenForUser } from "./editing-helpers.js";
import { cookieOf, seedGroup, seedNote, seedRole, seedUser, setMemberRole } from "./group-helpers.js";
import { buildTestApp, freshLimiters } from "./helpers.js";
import { pngOf, seedAttachment, seedSpaceItem } from "./storage-helpers.js";
import { download, issueDirect, tokenRow } from "./transfer-helpers.js";

const DIFFERENT_FILE = { error: { code: "forbidden", message: "This transfer token is for a different file." } };
const NO_ACCESS = { error: { code: "forbidden", message: "You don't have access to this file." } };

function getFile(app: FastifyInstance, itemId: string, token: string, query = ""): Promise<LightMyRequestResponse> {
  return app.inject({ method: "GET", url: `/api/space-items/${itemId}/file${query}`, headers: { authorization: `Bearer ${token}` } });
}

/** alice is a built-in member of G, so a library member of the file's space; her read-only credential issues the token. */
async function scene(db: Db, uploadsDir: string) {
  const alice = await seedUser(db);
  const g = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }]);
  const note = await seedNote(db, { groupId: g.id });
  const space = { kind: "group", id: g.id } as const;
  const file = await seedSpaceItem(db, space, { size: 64 });
  const bytes = pngOf(64);
  await writeFile(uploadFilePath(uploadsDir, file), bytes);
  await db.insert(noteReferences).values({ noteId: note.id, targetItemId: file, addedBy: alice.id });
  const pat = await seedTokenForUser(db, alice.id, "notes:read");
  const issued = await issueDirect(db, pat.tokenId, note.id, "space_file_download", file);
  return { alice, g, note, space, file, bytes, pat, issued };
}

describe("GET /api/space-items/:id/file with a space_file_download token", () => {
  it("a space-file token downloads only that file of that note", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const s = await scene(db, uploadsDir);
    const other = await seedSpaceItem(db, s.space, { size: 8 });
    await writeFile(uploadFilePath(uploadsDir, other), pngOf(8));
    await db.insert(noteReferences).values({ noteId: s.note.id, targetItemId: other, addedBy: s.alice.id });

    const ok = await getFile(app, s.file, s.issued.token);
    expect(ok.statusCode).toBe(200);
    expect(ok.rawPayload.equals(s.bytes)).toBe(true);
    expect((await getFile(app, s.file.toUpperCase(), s.issued.token)).statusCode).toBe(200);

    // The other file is in the same library and referenced by the same note, and alice can read it with her session.
    const res = await getFile(app, other, s.issued.token);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual(DIFFERENT_FILE);
    expect((await app.inject({ method: "GET", url: `/api/space-items/${other}/file`, cookies: await cookieOf(s.alice.id) })).statusCode).toBe(200);

    const withNote = await getFile(app, s.file, s.issued.token, `?note=${s.note.id}`);
    expect(withNote.statusCode).toBe(400);
    expect(withNote.json().error.code).toBe("invalid_body");

    const pat = await getFile(app, s.file, s.pat.token);
    expect(pat.statusCode).toBe(401);
    expect(pat.json().error.message).toBe(TRANSFER_PAT_MESSAGE);
  });

  it("charges tokenRead only after the access checks pass", async () => {
    const tokenRead = new FixedWindowLimiter({ limit: 1, windowMs: 60_000 });
    const { app, db, uploadsDir } = await buildTestApp({ limiters: freshLimiters({ tokenRead }) });
    const s = await scene(db, uploadsDir);
    expect((await getFile(app, randomUUID(), s.issued.token)).statusCode).toBe(403);
    await db.delete(noteReferences).where(eq(noteReferences.targetItemId, s.file));
    expect((await getFile(app, s.file, s.issued.token)).statusCode).toBe(403);
    await db.insert(noteReferences).values({ noteId: s.note.id, targetItemId: s.file });
    expect((await getFile(app, s.file, s.issued.token)).statusCode).toBe(200);
    const limited = await getFile(app, s.file, s.issued.token);
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ error: { code: "too_many_requests", message: "Too many requests. Wait a moment and try again." } });
  });

  it("each use rechecks: reference removed → 403; note moved to another space → 200 while a library member there, else 403; note unreadable → 403; item deleted → 401 (row cascaded)", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const s = await scene(db, uploadsDir);
    const expectStatus = async (status: number, body?: unknown) => {
      const res = await getFile(app, s.file, s.issued.token);
      expect(res.statusCode).toBe(status);
      if (body !== undefined) expect(res.json()).toEqual(body);
    };
    await expectStatus(200);

    await db.delete(noteReferences).where(and(eq(noteReferences.noteId, s.note.id), eq(noteReferences.targetItemId, s.file)));
    await expectStatus(403, NO_ACCESS);
    // Still a library member: her session reads the file without any note.
    expect((await app.inject({ method: "GET", url: `/api/space-items/${s.file}/file`, cookies: await cookieOf(s.alice.id) })).statusCode).toBe(200);
    await db.insert(noteReferences).values({ noteId: s.note.id, targetItemId: s.file });
    await expectStatus(200);

    // Moved to her personal space: she is still a library member of G, so the web serves the file through the note, and so does the token.
    await db.update(notes).set({ groupId: null, ownerId: s.alice.id }).where(eq(notes.id, s.note.id));
    await expectStatus(200);
    await setMemberRole(db, s.g.id, s.alice.id, await seedRole(db, s.g.id, "reader", { canRead: true }));
    await expectStatus(403, NO_ACCESS);
    await setMemberRole(db, s.g.id, s.alice.id, s.g.memberRoleId);
    await db.update(notes).set({ groupId: s.g.id, ownerId: null }).where(eq(notes.id, s.note.id));
    await expectStatus(200);

    await setMemberRole(db, s.g.id, s.alice.id, await seedRole(db, s.g.id, "no-read", {}));
    await expectStatus(403, NO_ACCESS);
    await setMemberRole(db, s.g.id, s.alice.id, s.g.memberRoleId);
    await expectStatus(200);

    await db.delete(spaceItems).where(eq(spaceItems.id, s.file));
    await expectStatus(401, { error: { code: "unauthorized", message: TRANSFER_INVALID_MESSAGE } });
    expect(await tokenRow(db, s.issued.id)).toBeUndefined();
  });

  it("a token for a note in another space than the file stops working once the user leaves the file's group, as the web stops serving it", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const s = await scene(db, uploadsDir);
    const personal = await seedNote(db, { ownerId: s.alice.id });
    await db.insert(noteReferences).values({ noteId: personal.id, targetItemId: s.file, addedBy: s.alice.id });
    const issued = await issueDirect(db, s.pat.tokenId, personal.id, "space_file_download", s.file);
    const web = async () => app.inject({ method: "GET", url: `/api/space-items/${s.file}/file?note=${personal.id}`, cookies: await cookieOf(s.alice.id) });

    const ok = await getFile(app, s.file, issued.token);
    expect(ok.statusCode).toBe(200);
    expect(ok.rawPayload.equals(s.bytes)).toBe(true);
    expect((await web()).statusCode).toBe(200);

    await db.delete(groupMembers).where(and(eq(groupMembers.groupId, s.g.id), eq(groupMembers.userId, s.alice.id)));
    const res = await getFile(app, s.file, issued.token);
    expect(res.statusCode).toBe(403);
    expect(res.json()).toEqual(NO_ACCESS);
    expect((await web()).statusCode).toBe(403);
  });

  it("attachment token on the space-file route and space-file token on the attachment route are both 403", async () => {
    const { app, db, uploadsDir } = await buildTestApp();
    const s = await scene(db, uploadsDir);
    const attachment = await seedAttachment(db, uploadsDir, s.note.id, s.alice.id, 12);
    const attachmentToken = await issueDirect(db, s.pat.tokenId, s.note.id, "download");
    expect((await download(app, attachment, { token: attachmentToken.token })).statusCode).toBe(200);
    expect((await getFile(app, s.file, s.issued.token)).statusCode).toBe(200);

    for (const res of [await getFile(app, s.file, attachmentToken.token), await download(app, attachment, { token: s.issued.token })]) {
      expect(res.statusCode).toBe(403);
      expect(res.json()).toEqual({ error: { code: "forbidden", message: TRANSFER_PURPOSE_MESSAGE } });
    }
  });

  it("issuing for a space item that doesn't exist is the FK violation the MCP tool maps to not_found", async () => {
    const { db, uploadsDir } = await buildTestApp();
    const s = await scene(db, uploadsDir);
    const err = await issueDirect(db, s.pat.tokenId, s.note.id, "space_file_download", randomUUID()).then(() => null, (e: unknown) => e);
    expect(pgErrorSummary(err)).toEqual({ code: "23503", constraint: TRANSFER_TOKENS_SPACE_ITEM_FK });
  });
});
