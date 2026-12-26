import { randomUUID } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { eq, sql } from "drizzle-orm";
import type { IssueTransferTokenSeam } from "../src/auth/tx/issue-transfer-token.js";
import { MAX_PENDING_UPLOAD_TOKENS } from "../src/auth/transfer-token.js";
import { loadConfig } from "../src/config.js";
import { apiTokens, noteReferences, notes, spaceItems, transferTokens, users } from "../src/db/schema.js";
import { FixedWindowLimiter } from "../src/http/rate-limit.js";
import { NOTE_NOT_FOUND_MESSAGE } from "../src/mcp/note-read.js";
import {
  CREATE_TRANSFER_TOKEN_DESCRIPTION_RO,
  CREATE_TRANSFER_TOKEN_DESCRIPTION_RW,
  DOWNLOAD_NEXT,
  REVOKED_MESSAGE,
  SPACE_FILE_DOWNLOAD_NEXT,
  SPACE_FILE_NOT_REFERENCED_MESSAGE,
  SPACE_FILE_UPLOAD_NEXT,
  SPACE_ITEM_ID_REQUIRED_MESSAGE,
  SPACE_ITEM_ID_UNEXPECTED_MESSAGE,
  STORAGE_FULL_HIDDEN_MESSAGE,
  TOO_MANY_PENDING_MESSAGE,
  UPLOAD_NEXT,
  VIEWER_UPLOAD_MESSAGE,
  storageFullVisibleMessage,
} from "../src/mcp/tools/create-transfer-token.js";
import { buildTestApp, freshLimiters } from "./helpers.js";
import { seedTokenForUser } from "./editing-helpers.js";
import { cookieOf, seedGroup, seedNote, seedRole, seedShare, seedUser, setMemberRole } from "./group-helpers.js";
import { mcpPost, rpc } from "./mcp-helpers.js";
import { MULTIPART, PNG_BYTES, expireToken, fileBody, issueDirect, ownerWithPat, upload } from "./transfer-helpers.js";
import { giveUserQuota, pngOf, seedAttachment, seedSpaceItem } from "./storage-helpers.js";
import { MAX_NOTE_REFERENCES, SESSION_COOKIE } from "@knotebook/shared";
import { writeFile } from "node:fs/promises";
import { uploadFilePath } from "../src/uploads/service.js";

// Uses buildTestApp without collab because create_transfer_token sits outside the deployment-shape gate; deterministic concurrency and no-plaintext-in-log tests are in mcp-transfer-flow.test.ts.
// PUBLIC_URL is deliberately a different https origin than inject's Host (`localhost:80`), proving `url`/`curl` come from PUBLIC_URL.
const ORIGIN = "https://kb.example.test:8443";
const config = loadConfig({ DATABASE_URL: "postgres://u:p@localhost:5432/test", APP_SECRET: "a".repeat(64), PUBLIC_URL: `${ORIGIN}/` });

type Payload = { purpose: string; noteId: string; token: string; expiresAt: string; url: string; method: string; curl: string; next: string };

async function call(app: Parameters<typeof mcpPost>[0], token: string, args: Record<string, unknown>) {
  const res = await mcpPost(app, rpc("tools/call", { name: "create_transfer_token", arguments: args }), { token });
  expect(res.statusCode).toBe(200);
  return res.json().result as { isError?: true; structuredContent?: Record<string, unknown>; content: Array<{ type: string; text: string }> };
}
async function toolsOf(app: Parameters<typeof mcpPost>[0], opts: { token?: string; cookie?: string }) {
  const res = await mcpPost(app, rpc("tools/list"), opts);
  expect(res.statusCode).toBe(200);
  return res.json().result.tools as Array<{
    name: string;
    description: string;
    inputSchema: { properties: Record<string, { enum?: string[]; description?: string; type?: string; pattern?: string; $ref?: string }> };
  }>;
}

describe("tools/list", () => {
  it("read-write credential: has create_transfer_token, a four-value purpose enum, space_item_id, and the read-write description", async () => {
    const { app, db } = await buildTestApp({ config });
    const o = await ownerWithPat(db);
    const tool = (await toolsOf(app, { token: o.pat })).find(t => t.name === "create_transfer_token");
    expect(tool).toBeDefined();
    expect(tool!.description).toBe(CREATE_TRANSFER_TOKEN_DESCRIPTION_RW);
    expect(tool!.inputSchema.properties.purpose!.enum).toEqual(["upload", "space_file_upload", "download", "space_file_download"]);
    expect(Object.keys(tool!.inputSchema.properties).sort()).toEqual(["note_id", "purpose", "space_item_id"]);
    // An `upload` file enters the note's content only via edit_note (#200), while `space_file_upload` needs no edit_note; also pins the older
    // wordings so re-adding them fails ("reference it with edit_note" would now read as the note's reference list).
    expect(tool!.inputSchema.properties.purpose!.description).toBe(
      "`upload` stores one file as an attachment of the note (then put it in the note's content with edit_note); " +
        "`space_file_upload` stores one file in the library of the note's space and adds it to the note's references, with no edit_note needed; " +
        "`download` fetches its attachments; `space_file_download` fetches the one library file named by `space_item_id`."
    );
    expect(tool!.inputSchema.properties.purpose!.description).not.toContain("adds one image to the note");
    expect(tool!.inputSchema.properties.purpose!.description).not.toContain("`download` fetches its files");
    expect(tool!.inputSchema.properties.purpose!.description).not.toContain("then reference it with edit_note");
  });

  // A schema object shared with note_id would be published as {"$ref": "#/properties/note_id"}, which drops this field's own description.
  for (const scope of ["notes:read notes:write", "notes:read"] as const) {
    it(`${scope}: space_item_id is published as its own string field with its description`, async () => {
      const { app, db } = await buildTestApp({ config });
      const o = await ownerWithPat(db, scope);
      const prop = (await toolsOf(app, { token: o.pat })).find(t => t.name === "create_transfer_token")!.inputSchema.properties.space_item_id!;
      expect(prop.$ref).toBeUndefined();
      expect(prop.type).toBe("string");
      expect(prop.description).toBe(
        "Only with `space_file_download`, which requires it: the `itemId` of a file the note references, as listed by " +
          "list_note_references."
      );
    });
  }

  it("read-only credential: tool present, enum is the two download purposes, read-only description (does not describe the upload purpose)", async () => {
    const { app, db } = await buildTestApp({ config });
    const o = await ownerWithPat(db, "notes:read");
    const tool = (await toolsOf(app, { token: o.pat })).find(t => t.name === "create_transfer_token");
    expect(tool!.description).toBe(CREATE_TRANSFER_TOKEN_DESCRIPTION_RO);
    // The read-only description already contains "uploads" (`/api/uploads/<id>`); what must be excluded is describing the `upload` purpose:
    expect(tool!.description).not.toContain("`upload`");
    expect(tool!.description).not.toContain("upload a file");
    expect(tool!.description).not.toContain("space_file_upload");
    expect(tool!.inputSchema.properties.purpose!.description).not.toContain("space_file_upload");
    expect(tool!.inputSchema.properties.purpose!.enum).toEqual(["download", "space_file_download"]);
    expect(Object.keys(tool!.inputSchema.properties).sort()).toEqual(["note_id", "purpose", "space_item_id"]);
    expect(tool!.inputSchema.properties.purpose!.description).toBe(
      "`download` fetches its attachments; `space_file_download` fetches the one library file named by `space_item_id`."
    );
  });

  it("descriptions tell attachments and a referenced library file apart, and no longer say download fetches any file uploaded to the note", async () => {
    const downloads =
      "`download` fetches the note's attachments (files uploaded to it; their ids appear as `/api/uploads/<id>` in its markdown); `space_file_download` " +
      "fetches one file the note references, given as `space_item_id`: a file list_note_references lists as `accessible`, from the " +
      "library of the note's space or of another space whose library you are a member of.";
    for (const d of [CREATE_TRANSFER_TOKEN_DESCRIPTION_RW, CREATE_TRANSFER_TOKEN_DESCRIPTION_RO]) {
      expect(d).toContain(downloads);
      expect(d.toLowerCase()).not.toContain("any file uploaded to that note");
    }
    expect(CREATE_TRANSFER_TOKEN_DESCRIPTION_RW).toContain("upload a file to a note or download a file from it");
    expect(CREATE_TRANSFER_TOKEN_DESCRIPTION_RO).toContain("download a file from a note");
    // Both upload purposes, where each puts the file, and that only `upload` needs edit_note afterwards.
    expect(CREATE_TRANSFER_TOKEN_DESCRIPTION_RW).toContain(
      "`upload` stores it as an attachment of the note, to be put in the note's content with edit_note; `space_file_upload` " +
        "stores it in the library of the space the note is in when the file is sent and adds it to the note's references, with no " +
        "edit_note needed. Both need edit access to the note and are good for one file."
    );
    expect(CREATE_TRANSFER_TOKEN_DESCRIPTION_RW).not.toContain("`upload` needs edit access and is good for one file.");
    expect(DOWNLOAD_NEXT).toContain(
      "This token fetches the note's attachments, any number of times until `expiresAt`; for a file from a space's library " +
        "that the note references, ask for a `space_file_download` token instead."
    );
    expect(DOWNLOAD_NEXT).toContain("A 403 means this token can't fetch that file: it isn't an attachment of this note, or you can no longer read this one.");
    expect(DOWNLOAD_NEXT.toLowerCase()).not.toContain("any file uploaded to this note");
    expect(DOWNLOAD_NEXT).not.toContain("it belongs to another note");
  });

  it("session (cookie) on /api/mcp: no create_transfer_token", async () => {
    const { app, db } = await buildTestApp({ config });
    const o = await ownerWithPat(db);
    const cookie = (await cookieOf(o.userId))[SESSION_COOKIE]!;
    const names = (await toolsOf(app, { cookie })).map(t => t.name);
    expect(names).not.toContain("create_transfer_token");
  });

  it("read-only credential with purpose:upload -> SDK input validation error (no code), and tokenWrite is not charged", async () => {
    const tokenWrite = new FixedWindowLimiter({ limit: 1, windowMs: 600_000 });
    const { app, db } = await buildTestApp({ config, limiters: freshLimiters({ tokenWrite }) });
    const o = await ownerWithPat(db, "notes:read");
    const r = await call(app, o.pat, { note_id: o.noteId, purpose: "upload" });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toBeUndefined();
    expect(await db.select().from(transferTokens)).toHaveLength(0);
    // Same user's read-write credential: tokenWrite (key token:<userId>) still has its 1 remaining slot
    const { token: rw } = await seedTokenForUser(db, o.userId, "notes:read notes:write");
    const write = await mcpPost(app, rpc("tools/call", { name: "create_note", arguments: {} }), { token: rw });
    expect(write.json().result.isError).toBeUndefined();
  });
});

describe("create_transfer_token flow", () => {
  it("upload happy path: url/curl/next verbatim; noteId lowercased (uppercase input); expiresAt about now + 10 min; method POST", async () => {
    const { app, db } = await buildTestApp({ config });
    const o = await ownerWithPat(db);
    const before = Date.now();
    const r = await call(app, o.pat, { note_id: o.noteId.toUpperCase(), purpose: "upload" });
    expect(r.isError).toBeUndefined();
    const p = r.structuredContent as Payload;
    expect(r.content[0]!.text).toBe(JSON.stringify(p));
    expect(p.purpose).toBe("upload");
    expect(p.noteId).toBe(o.noteId);
    expect(p.token).toMatch(/^knbt_[A-Za-z0-9_-]{43}$/);
    expect(p.method).toBe("POST");
    expect(p.url).toBe(`${ORIGIN}/api/notes/${o.noteId}/uploads`);
    expect(p.curl).toBe(`curl -sS -X POST -H "Authorization: Bearer ${p.token}" -F "file=@<path-to-file>" "${ORIGIN}/api/notes/${o.noteId}/uploads"`);
    expect(p.next).toBe(UPLOAD_NEXT);
    // The bearerMiss 429 replaces a 401, so the token may already be used: only "this rejection doesn't use it up" can be claimed.
    expect(UPLOAD_NEXT).toContain("A 403 or 429 doesn't use the token up");
    expect(UPLOAD_NEXT).not.toContain("leaves the token unused");
    // Verbatim text, including the two 409 sentences added with the storage quota (after the 404 sentence, before the 413/415 one).
    expect(UPLOAD_NEXT).toBe(
      "The reply is JSON `{id, url, mime, kind}`, where `kind` is `image`, `audio`, `video` or `file`. Put an image (PNG, JPEG, GIF, WebP or SVG) in the note with " +
        "edit_note using markdown `![description](url)`, audio as `<audio src=\"url\" data-name=\"name\"></audio>`, video as `<video src=\"url\" data-name=\"name\"></video>` and any other file as `<embed src=\"url\" data-name=\"name\">`, with `url` exactly as returned " +
        "(`/api/uploads/<id>`, relative). The token is good for one upload until `expiresAt`. A 401 " +
        "means the token can't be used (expired, already used, or revoked) — ask for a new one. A 403 or 429 doesn't use the " +
        "token up (after a 429, wait a moment and retry), unless the 403 is for a role lost while the file was uploading; a 404 means the note is gone or you can no longer see it, and one that comes while the file is uploading comes after the token was used up. A 409 " +
        "`storage_quota_exceeded` means the note's storage space has no room for this file: don't retry until space has been " +
        "freed, and then ask for a new token. A 409 `server_busy` means the server was busy and the token is used up: ask for " +
        "a new token and retry. Once the server has started reading the file, a rejection (for example 413: over the size limit, " +
        "415: not a supported type — an image (PNG, JPEG, GIF, WebP or SVG), audio, video, a PDF, an Office or OpenDocument file, or a text file) still uses the token up. " +
        "If curl reports a connection error (a reset or a failed send) instead of a status, the server most likely refused the file — too large, not a supported type, or no room in the space — and the token is used up: check the file's size, type and the space's room before asking for a new token."
    );
    const exp = Date.parse(p.expiresAt);
    expect(exp).toBeGreaterThanOrEqual(before + 10 * 60_000 - 5_000);
    expect(exp).toBeLessThanOrEqual(Date.now() + 10 * 60_000 + 5_000);
  });

  it("download happy path: url has an <upload_id> placeholder, curl verbatim, method GET, next verbatim", async () => {
    const { app, db } = await buildTestApp({ config });
    const o = await ownerWithPat(db);
    const p = (await call(app, o.pat, { note_id: o.noteId, purpose: "download" })).structuredContent as Payload;
    expect(p.method).toBe("GET");
    expect(p.url).toBe(`${ORIGIN}/api/uploads/<upload_id>`);
    expect(p.curl).toBe(`curl -sS -H "Authorization: Bearer ${p.token}" -o <output-file> "${ORIGIN}/api/uploads/<upload_id>"`);
    expect(p.next).toBe(DOWNLOAD_NEXT);
    // The description promises "what its status codes mean": every code GET can answer (401/403/404/429) must be mentioned.
    for (const code of ["401", "403", "404", "429"]) expect(DOWNLOAD_NEXT).toContain(`A ${code} `);
  });

  it("note the caller cannot see and a nonexistent note give the same not_found (byte-identical)", async () => {
    const { app, db } = await buildTestApp({ config });
    const o = await ownerWithPat(db);
    const stranger = await ownerWithPat(db);
    const hidden = await call(app, o.pat, { note_id: stranger.noteId, purpose: "download" });
    const missing = await call(app, o.pat, { note_id: randomUUID(), purpose: "download" });
    expect(hidden.structuredContent).toEqual({ code: "not_found", message: NOTE_NOT_FOUND_MESSAGE });
    expect(hidden.content[0]!.text).toBe(missing.content[0]!.text);
  });

  it("viewer: upload -> forbidden (verbatim message); download is issued", async () => {
    const { app, db } = await buildTestApp({ config });
    const owner = await ownerWithPat(db);
    const viewer = await seedUser(db);
    const { token } = await seedTokenForUser(db, viewer.id);
    await seedShare(db, owner.noteId, viewer.id, "viewer");
    expect((await call(app, token, { note_id: owner.noteId, purpose: "upload" })).structuredContent).toEqual({
      code: "forbidden",
      message: VIEWER_UPLOAD_MESSAGE,
    });
    expect((await call(app, token, { note_id: owner.noteId, purpose: "download" })).isError).toBeUndefined();
  });

  it("upload charges tokenWrite (limit:1 -> second issuance too_many_requests) and not contentRead; download charges contentRead and not tokenWrite", async () => {
    const tokenWrite = new FixedWindowLimiter({ limit: 1, windowMs: 600_000 });
    const contentRead = new FixedWindowLimiter({ limit: 1, windowMs: 60_000 });
    const { app, db } = await buildTestApp({ config, limiters: freshLimiters({ tokenWrite, contentRead }) });
    const o = await ownerWithPat(db);
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "upload" })).isError).toBeUndefined();
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "upload" })).structuredContent!.code).toBe("too_many_requests");
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "download" })).isError).toBeUndefined();
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "download" })).structuredContent!.code).toBe("too_many_requests");
  });

  // upload charges tokenWrite before checking note access, so issuing for an invisible note still charges. If requireWriteScope
  // moved after resolveNoteAccess, none would return before the charge and the second issuance below would succeed.
  it("upload for an invisible note: not_found, but tokenWrite is charged (limit:1 -> a following upload for the caller's own note gets too_many_requests)", async () => {
    const tokenWrite = new FixedWindowLimiter({ limit: 1, windowMs: 600_000 });
    const { app, db } = await buildTestApp({ config, limiters: freshLimiters({ tokenWrite }) });
    const o = await ownerWithPat(db);
    const stranger = await ownerWithPat(db);
    expect((await call(app, o.pat, { note_id: stranger.noteId, purpose: "upload" })).structuredContent).toEqual({
      code: "not_found",
      message: NOTE_NOT_FOUND_MESSAGE,
    });
    // Pin the message too: too_many_requests is also the pending-limit code (TOO_MANY_PENDING_MESSAGE), so the code alone can't
    // tell a limiter rejection. Literal copied from RATE_LIMITED_MESSAGE in `mcp/write-scope.ts` (not exported).
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "upload" })).structuredContent).toEqual({
      code: "too_many_requests",
      message: "Too many writes with this credential right now. Wait a few minutes before writing again.",
    });
    expect(await db.select().from(transferTokens)).toHaveLength(0);
  });

  it("parent credential with 60 s left: expiresAt is capped to it; next and the description make no time promise other than 10 min", async () => {
    const { app, db } = await buildTestApp({ config });
    const o = await ownerWithPat(db);
    const parentExp = new Date(Date.now() + 60_000);
    await db.update(apiTokens).set({ accessExpiresAt: parentExp }).where(eq(apiTokens.id, o.patId));
    const p = (await call(app, o.pat, { note_id: o.noteId, purpose: "upload" })).structuredContent as Payload;
    expect(Date.parse(p.expiresAt)).toBe(parentExp.getTime());
    for (const s of [UPLOAD_NEXT, DOWNLOAD_NEXT, SPACE_FILE_DOWNLOAD_NEXT, CREATE_TRANSFER_TOKEN_DESCRIPTION_RW, CREATE_TRANSFER_TOKEN_DESCRIPTION_RO]) {
      expect(s.match(/\d+\s*(?:minutes?|seconds?|hours?)/g) ?? [], s).toEqual(s.includes("10 minutes") ? ["10 minutes"] : []);
    }
  });

  it("parent credential deleted mid-issuance (beforeLock hook): unauthorized, zero rows", async () => {
    const seam: IssueTransferTokenSeam = {};
    const { app, db } = await buildTestApp({ config, mcpTestHooks: { issueTransferToken: seam } });
    const o = await ownerWithPat(db);
    seam.beforeLock = async () => {
      await db.delete(apiTokens).where(eq(apiTokens.id, o.patId));
    };
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "upload" })).structuredContent).toEqual({
      code: "unauthorized",
      message: REVOKED_MESSAGE,
    });
    expect(await db.select().from(transferTokens)).toHaveLength(0);
  });

  it("parent credential expires mid-issuance (beforeLock hook sets access_expires_at to the past): expiry_chk -> unauthorized", async () => {
    const seam: IssueTransferTokenSeam = {};
    const { app, db } = await buildTestApp({ config, mcpTestHooks: { issueTransferToken: seam } });
    const o = await ownerWithPat(db);
    seam.beforeLock = async () => {
      await db.update(apiTokens).set({ accessExpiresAt: sql`now() - interval '1 second'` }).where(eq(apiTokens.id, o.patId));
    };
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "download" })).structuredContent).toEqual({
      code: "unauthorized",
      message: REVOKED_MESSAGE,
    });
  });

  for (const purpose of ["upload", "download"] as const) {
    it(`note deleted after resolveNoteAccess (afterCount hook, ${purpose}): not_found with NOTE_NOT_FOUND_MESSAGE`, async () => {
      const seam: IssueTransferTokenSeam = {};
      const { app, db } = await buildTestApp({ config, mcpTestHooks: { issueTransferToken: seam } });
      const o = await ownerWithPat(db);
      seam.afterCount = async () => {
        await db.delete(notes).where(eq(notes.id, o.noteId));
      };
      expect((await call(app, o.pat, { note_id: o.noteId, purpose })).structuredContent).toEqual({ code: "not_found", message: NOTE_NOT_FOUND_MESSAGE });
    });
  }

  it("basic pending limit: 5 upload tokens in a row, 6th gets too_many_requests (verbatim); usable again after one is used (POST 201) or one expires; download is unlimited", async () => {
    const { app, db } = await buildTestApp({ config });
    const o = await ownerWithPat(db);
    expect(TOO_MANY_PENDING_MESSAGE).toContain(` ${MAX_PENDING_UPLOAD_TOKENS} unused upload tokens`);
    const tokens: Payload[] = [];
    for (let i = 0; i < 5; i++) tokens.push((await call(app, o.pat, { note_id: o.noteId, purpose: "upload" })).structuredContent as Payload);
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "upload" })).structuredContent).toEqual({
      code: "too_many_requests",
      message: TOO_MANY_PENDING_MESSAGE,
    });
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "download" })).isError).toBeUndefined();
    expect((await upload(app, o.noteId, fileBody(PNG_BYTES), { token: tokens[0]!.token })).statusCode).toBe(201);
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "upload" })).isError).toBeUndefined();
    const [row] = await db
      .select({ id: transferTokens.id })
      .from(transferTokens)
      .where(sql`${transferTokens.purpose} = 'upload' and ${transferTokens.consumedAt} is null`)
      .limit(1);
    await expireToken(db, row!.id);
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "upload" })).isError).toBeUndefined();
  });
});

describe("storage quota \"already full\" precheck (#200)", () => {
  const GIB2 = 2 ** 31;
  const rowCount = async (db: Awaited<ReturnType<typeof buildTestApp>>["db"]) => (await db.select({ id: transferTokens.id }).from(transferTokens)).length;

  it("visible form (note owner): storage_quota_exceeded, verbatim message (two numbers via formatBytes), extra has both raw numbers; no token issued (row count unchanged)", async () => {
    const { app, db, uploadsDir } = await buildTestApp({ config });
    const o = await ownerWithPat(db);
    await giveUserQuota(db, o.userId, GIB2);
    // Two 1 GiB rows make 2 GiB.
    for (let i = 0; i < 2; i++) await seedAttachment(db, uploadsDir, o.noteId, o.userId, GIB2 / 2, { noFile: true });
    const before = await rowCount(db);
    const r = await call(app, o.pat, { note_id: o.noteId, purpose: "upload" });
    expect(r.isError).toBe(true);
    expect(r.structuredContent).toEqual({
      code: "storage_quota_exceeded",
      message:
        "This note's storage space is full (2 GB of 2 GB used), so no file can be uploaded to it. A site admin can assign a larger storage plan; deleting notes that have files also frees space.",
      usedBytes: GIB2,
      quotaBytes: GIB2,
    });
    expect(r.content[0]!.text).toBe(JSON.stringify(r.structuredContent));
    expect(storageFullVisibleMessage(GIB2, GIB2)).toBe((r.structuredContent as { message: string }).message);
    expect(await rowCount(db)).toBe(before);
  });

  it("hidden form (shared editor): verbatim message, no extra; no token issued", async () => {
    const { app, db, uploadsDir } = await buildTestApp({ config });
    const owner = await ownerWithPat(db);
    const editor = await seedUser(db);
    const { token } = await seedTokenForUser(db, editor.id);
    await seedShare(db, owner.noteId, editor.id, "editor");
    await giveUserQuota(db, owner.userId, 1000);
    await seedAttachment(db, uploadsDir, owner.noteId, owner.userId, 1000, { noFile: true });
    const before = await rowCount(db);
    const r = await call(app, token, { note_id: owner.noteId, purpose: "upload" });
    expect(r.structuredContent).toEqual({
      code: "storage_quota_exceeded",
      message: "This note's storage space is full, so no file can be uploaded to it. Ask the note's owner or a site admin for more space.",
    });
    expect(STORAGE_FULL_HIDDEN_MESSAGE).toBe((r.structuredContent as { message: string }).message);
    expect(await rowCount(db)).toBe(before);
  });

  it("shared editor who is a site admin gets the visible form (isAdmin is read by a statement outside the transaction)", async () => {
    const { app, db, uploadsDir } = await buildTestApp({ config });
    const owner = await ownerWithPat(db);
    const admin = await seedUser(db);
    await db.update(users).set({ isAdmin: true }).where(eq(users.id, admin.id));
    const { token } = await seedTokenForUser(db, admin.id);
    await seedShare(db, owner.noteId, admin.id, "editor");
    await giveUserQuota(db, owner.userId, 1536);
    await seedAttachment(db, uploadsDir, owner.noteId, owner.userId, 2048, { noFile: true });
    const r = await call(app, token, { note_id: owner.noteId, purpose: "upload" });
    expect(r.structuredContent).toEqual({
      code: "storage_quota_exceeded",
      message: storageFullVisibleMessage(2048, 1536),
      usedBytes: 2048,
      quotaBytes: 1536,
    });
    expect(storageFullVisibleMessage(2048, 1536)).toContain("(2 KB of 1.5 KB used)");
  });

  it("download has no precheck: still issued when storage is full (one more row)", async () => {
    const { app, db, uploadsDir } = await buildTestApp({ config });
    const o = await ownerWithPat(db);
    await giveUserQuota(db, o.userId, 1000);
    await seedAttachment(db, uploadsDir, o.noteId, o.userId, 1000, { noFile: true });
    const before = await rowCount(db);
    const r = await call(app, o.pat, { note_id: o.noteId, purpose: "download" });
    expect(r.isError).toBeUndefined();
    expect((r.structuredContent as Payload).purpose).toBe("download");
    expect(await rowCount(db)).toBe(before + 1);
  });

  it("under quota (1 byte short): upload is issued; the precheck only blocks used >= quota", async () => {
    const { app, db, uploadsDir } = await buildTestApp({ config });
    const o = await ownerWithPat(db);
    await giveUserQuota(db, o.userId, 1000);
    await seedAttachment(db, uploadsDir, o.noteId, o.userId, 999, { noFile: true });
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "upload" })).isError).toBeUndefined();
  });
});

describe("cleanup", () => {
  it("an expired row is gone after the next successful issuance (fire-and-forget, awaited); an unexpired one stays", async () => {
    const { app, db } = await buildTestApp({ config });
    const o = await ownerWithPat(db);
    const dead = await issueDirect(db, o.patId, o.noteId, "download");
    const live = await issueDirect(db, o.patId, o.noteId, "download");
    await expireToken(db, dead.id);
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "download" })).isError).toBeUndefined();
    await vi.waitFor(
      async () => {
        const ids = (await db.select({ id: transferTokens.id }).from(transferTokens)).map(r => r.id);
        expect(ids).not.toContain(dead.id);
        expect(ids).toContain(live.id);
      },
      { timeout: 5_000 }
    );
  });
});

describe("space_file_download", () => {
  /** alice is a built-in member of G, so a library member of the file's space. */
  async function spaceScene(db: Awaited<ReturnType<typeof buildTestApp>>["db"], uploadsDir: string, scope: "notes:read notes:write" | "notes:read" = "notes:read notes:write") {
    const alice = await seedUser(db);
    const { token: pat } = await seedTokenForUser(db, alice.id, scope);
    const g = await seedGroup(db, "G", [{ userId: alice.id, role: "member" }]);
    const note = await seedNote(db, { groupId: g.id });
    const file = await seedSpaceItem(db, { kind: "group", id: g.id }, { size: 32 });
    const bytes = pngOf(32);
    await writeFile(uploadFilePath(uploadsDir, file), bytes);
    await db.insert(noteReferences).values({ noteId: note.id, targetItemId: file, addedBy: alice.id });
    return { alice, pat, g, noteId: note.id, file, bytes };
  }
  const fetchWith = (app: Awaited<ReturnType<typeof buildTestApp>>["app"], p: Payload) =>
    app.inject({ method: "GET", url: new URL(p.url).pathname, headers: { authorization: `Bearer ${p.token}` } });

  it("happy path: url names the file, curl and next verbatim, method GET, ids lowercased; the token downloads the file", async () => {
    const { app, db, uploadsDir } = await buildTestApp({ config });
    const s = await spaceScene(db, uploadsDir);
    const r = await call(app, s.pat, { note_id: s.noteId.toUpperCase(), purpose: "space_file_download", space_item_id: s.file.toUpperCase() });
    expect(r.isError).toBeUndefined();
    const p = r.structuredContent as Payload;
    expect(p.purpose).toBe("space_file_download");
    expect(p.noteId).toBe(s.noteId);
    expect(p.method).toBe("GET");
    expect(p.url).toBe(`${ORIGIN}/api/space-items/${s.file}/file`);
    expect(p.curl).toBe(`curl -sS -H "Authorization: Bearer ${p.token}" -o <output-file> "${ORIGIN}/api/space-items/${s.file}/file"`);
    expect(p.next).toBe(SPACE_FILE_DOWNLOAD_NEXT);
    expect(SPACE_FILE_DOWNLOAD_NEXT).toBe(
      "Run the `curl` as given: this token fetches only that one file, any number of times until `expiresAt`, while the " +
        "note still references it, you can read the note, and the file is in the note's space or you are a member of its " +
        "library. A 401 means the token can't be used (for example it expired, the credential was revoked, or the file or the " +
        "note was deleted permanently) — ask for a new one if you still need the file. A 403 means it can't fetch that file " +
        "now: the address names another file, the note no longer references it, you can no longer read the note, or the note " +
        "and the file aren't in the same space and you aren't a member of the file's library. A 404 means the file was just " +
        "deleted. A 429 means too many requests: wait a moment and retry with the same token."
    );
    for (const code of ["401", "403", "404", "429"]) expect(SPACE_FILE_DOWNLOAD_NEXT).toContain(`A ${code} `);
    expect((await db.select({ spaceItemId: transferTokens.spaceItemId }).from(transferTokens))).toEqual([{ spaceItemId: s.file }]);
    const res = await fetchWith(app, p);
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(s.bytes)).toBe(true);
  });

  it("a read-only token can issue space_file_download and download the file", async () => {
    const { app, db, uploadsDir } = await buildTestApp({ config });
    const s = await spaceScene(db, uploadsDir, "notes:read");
    const r = await call(app, s.pat, { note_id: s.noteId, purpose: "space_file_download", space_item_id: s.file });
    expect(r.isError).toBeUndefined();
    const res = await fetchWith(app, r.structuredContent as Payload);
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(s.bytes)).toBe(true);
  });

  it("issuing for an item the note doesn't reference, a link, a missing id, or another space's file whose library you aren't in, is not_found with the same message", async () => {
    const { app, db, uploadsDir } = await buildTestApp({ config });
    const s = await spaceScene(db, uploadsDir);
    const bob = await seedUser(db);
    // alice is a library member of G, which must not be enough without a reference.
    const unreferenced = await seedSpaceItem(db, { kind: "group", id: s.g.id }, { size: 8 });
    const bobsFile = await seedSpaceItem(db, { kind: "user", id: bob.id }, { size: 8 });
    const link = await seedSpaceItem(db, { kind: "group", id: s.g.id }, { url: "https://a.example/" });
    await db.insert(noteReferences).values([
      { noteId: s.noteId, targetItemId: bobsFile },
      { noteId: s.noteId, targetItemId: link },
    ]);
    for (const itemId of [unreferenced, bobsFile, link, randomUUID()]) {
      const r = await call(app, s.pat, { note_id: s.noteId, purpose: "space_file_download", space_item_id: itemId });
      expect(r.structuredContent, itemId).toEqual({ code: "not_found", message: SPACE_FILE_NOT_REFERENCED_MESSAGE });
    }
    expect(SPACE_FILE_NOT_REFERENCED_MESSAGE).toBe("This note has no reference to a file with that id that you can read.");
    const stranger = await ownerWithPat(db);
    expect((await call(app, s.pat, { note_id: stranger.noteId, purpose: "space_file_download", space_item_id: s.file })).structuredContent).toEqual({
      code: "not_found",
      message: NOTE_NOT_FOUND_MESSAGE,
    });
    expect(await db.select().from(transferTokens)).toHaveLength(0);
  });

  it("a file of another space's library: issued to a library member of that space, as the web serves it, and refused once she isn't one", async () => {
    const { app, db, uploadsDir } = await buildTestApp({ config });
    const s = await spaceScene(db, uploadsDir);
    const own = await seedSpaceItem(db, { kind: "user", id: s.alice.id }, { size: 16 });
    const ownBytes = pngOf(16);
    await writeFile(uploadFilePath(uploadsDir, own), ownBytes);
    await db.insert(noteReferences).values({ noteId: s.noteId, targetItemId: own });
    const issuedOwn = await call(app, s.pat, { note_id: s.noteId, purpose: "space_file_download", space_item_id: own });
    expect(issuedOwn.isError).toBeUndefined();
    const ownRes = await fetchWith(app, issuedOwn.structuredContent as Payload);
    expect(ownRes.statusCode).toBe(200);
    expect(ownRes.rawPayload.equals(ownBytes)).toBe(true);

    // The note moves out of G; the reference row stays, and alice is still a library member of G.
    await db.update(notes).set({ groupId: null, ownerId: s.alice.id }).where(eq(notes.id, s.noteId));
    const issued = await call(app, s.pat, { note_id: s.noteId, purpose: "space_file_download", space_item_id: s.file });
    expect(issued.isError).toBeUndefined();
    const res = await fetchWith(app, issued.structuredContent as Payload);
    expect(res.statusCode).toBe(200);
    expect(res.rawPayload.equals(s.bytes)).toBe(true);
    const web = await app.inject({ method: "GET", url: `/api/space-items/${s.file}/file?note=${s.noteId}`, cookies: await cookieOf(s.alice.id) });
    expect(web.statusCode).toBe(200);

    // A role that can read G's notes but isn't a library role: the web refuses the file through this note, and so does the tool.
    await setMemberRole(db, s.g.id, s.alice.id, await seedRole(db, s.g.id, "reader", { canRead: true }));
    expect((await app.inject({ method: "GET", url: `/api/space-items/${s.file}/file?note=${s.noteId}`, cookies: await cookieOf(s.alice.id) })).statusCode).toBe(403);
    expect((await call(app, s.pat, { note_id: s.noteId, purpose: "space_file_download", space_item_id: s.file })).structuredContent).toEqual({
      code: "not_found",
      message: SPACE_FILE_NOT_REFERENCED_MESSAGE,
    });
  });

  it("space_item_id with another purpose, or missing with space_file_download, is invalid_body before anything is charged", async () => {
    const tokenWrite = new FixedWindowLimiter({ limit: 1, windowMs: 600_000 });
    const contentRead = new FixedWindowLimiter({ limit: 1, windowMs: 60_000 });
    const { app, db, uploadsDir } = await buildTestApp({ config, limiters: freshLimiters({ tokenWrite, contentRead }) });
    const s = await spaceScene(db, uploadsDir);
    for (const purpose of ["upload", "space_file_upload", "download"]) {
      expect((await call(app, s.pat, { note_id: s.noteId, purpose, space_item_id: s.file })).structuredContent).toEqual({
        code: "invalid_body",
        message: SPACE_ITEM_ID_UNEXPECTED_MESSAGE,
      });
    }
    expect((await call(app, s.pat, { note_id: s.noteId, purpose: "space_file_download" })).structuredContent).toEqual({
      code: "invalid_body",
      message: SPACE_ITEM_ID_REQUIRED_MESSAGE,
    });
    expect(SPACE_ITEM_ID_REQUIRED_MESSAGE).toBe(
      "`space_file_download` needs `space_item_id`: the `itemId` of a file the note references, as listed by list_note_references."
    );
    expect(SPACE_ITEM_ID_UNEXPECTED_MESSAGE).toBe("`space_item_id` is only taken with `space_file_download`.");
    expect(await db.select().from(transferTokens)).toHaveLength(0);
    expect((await call(app, s.pat, { note_id: s.noteId, purpose: "upload" })).isError).toBeUndefined();
    expect((await call(app, s.pat, { note_id: s.noteId, purpose: "space_file_download", space_item_id: s.file })).isError).toBeUndefined();
    // space_file_download charges contentRead, like download.
    expect((await call(app, s.pat, { note_id: s.noteId, purpose: "download" })).structuredContent!.code).toBe("too_many_requests");
  });

  it("file deleted after the access check (afterCount hook): not_found with the same message", async () => {
    const seam: IssueTransferTokenSeam = {};
    const { app, db, uploadsDir } = await buildTestApp({ config, mcpTestHooks: { issueTransferToken: seam } });
    const s = await spaceScene(db, uploadsDir);
    seam.afterCount = async () => {
      await db.delete(spaceItems).where(eq(spaceItems.id, s.file));
    };
    expect((await call(app, s.pat, { note_id: s.noteId, purpose: "space_file_download", space_item_id: s.file })).structuredContent).toEqual({
      code: "not_found",
      message: SPACE_FILE_NOT_REFERENCED_MESSAGE,
    });
  });
});

describe("space_file_upload", () => {
  type Db = Awaited<ReturnType<typeof buildTestApp>>["db"];
  async function seedRefs(db: Db, noteId: string, ownerId: string, n: number): Promise<void> {
    const links = await db
      .insert(spaceItems)
      .values(Array.from({ length: n }, (_, i) => ({ ownerId, kind: "link", url: `https://filler.example/${randomUUID()}/${i}` })))
      .returning({ id: spaceItems.id });
    await db.insert(noteReferences).values(links.map(l => ({ noteId, targetItemId: l.id, addedBy: ownerId })));
  }
  const rowCount = async (db: Db) => (await db.select({ id: transferTokens.id }).from(transferTokens)).length;

  it("happy path: url is the note's references/files route, curl and next verbatim, method POST; the token stores and references the file as next describes", async () => {
    const { app, db } = await buildTestApp({ config });
    const o = await ownerWithPat(db);
    const r = await call(app, o.pat, { note_id: o.noteId.toUpperCase(), purpose: "space_file_upload" });
    expect(r.isError).toBeUndefined();
    const p = r.structuredContent as Payload;
    expect(p.purpose).toBe("space_file_upload");
    expect(p.noteId).toBe(o.noteId);
    expect(p.method).toBe("POST");
    expect(p.url).toBe(`${ORIGIN}/api/notes/${o.noteId}/references/files`);
    expect(p.curl).toBe(`curl -sS -X POST -H "Authorization: Bearer ${p.token}" -F "file=@<path-to-file>" "${ORIGIN}/api/notes/${o.noteId}/references/files"`);
    expect(p.next).toBe(SPACE_FILE_UPLOAD_NEXT);
    expect(SPACE_FILE_UPLOAD_NEXT).toBe(
      "The reply is JSON `{item, reference}`: `item` is the file as stored in the library of the space the note is in (its `id`, " +
        "`fileName`, `mime`, `size` and a few more fields) and `reference.id` is the note's new reference to it; list_note_references " +
        "shows them as `itemId` and `referenceId`. The file is already among the note's references, so there is nothing to add with " +
        "edit_note. The token is good for one upload until `expiresAt`. A 401 means the token can't be used (expired, already used, " +
        "or revoked) — ask for a new one. A 403 or 429 doesn't use the token up (after a 429, wait a moment and retry), unless the " +
        "403 is for a role lost while the file was uploading; a 404 means the note is gone or you can no longer see it, or it was " +
        "moved to another space just as the server was storing the file, and one that comes while the file is uploading comes after " +
        "the token was used up. A 409 `reference_limit_reached` means the note already " +
        "has 200 references, the most it can have: it doesn't use the token up unless the 200th was added while the file was " +
        "uploading, so once one has been removed, retry with the same token, and ask for a new one if that answers 401. A 409 " +
        "`storage_quota_exceeded` means the note's storage space has no room for this file: don't retry until space has been freed, " +
        "and then ask for a new token. A 409 `server_busy` means the server was busy and the token is used up: ask for a new token " +
        "and retry. Once the server has started reading the file, a rejection (for example 413: over the size limit, 415: not a " +
        "supported type — an image (PNG, JPEG, GIF, WebP or SVG), audio, video, a PDF, an Office or OpenDocument file, or a text " +
        "file) still uses the token up. If curl reports a connection error (a reset or a failed send) instead of a status, the " +
        "server most likely refused the file — too large, not a supported type, no room in the space, or the note already has 200 " +
        "references: check those before retrying with the same token, and ask for a new one if that answers 401."
    );
    expect(SPACE_FILE_UPLOAD_NEXT).toContain(` ${MAX_NOTE_REFERENCES} references, the most it can have`);
    // Every status the route can answer this token with, as given.
    for (const code of ["401", "403", "404", "409", "413", "415", "429"]) expect(SPACE_FILE_UPLOAD_NEXT).toMatch(new RegExp(`\\b${code}\\b`));

    const res = await app.inject({
      method: "POST",
      url: new URL(p.url).pathname,
      headers: { "content-type": MULTIPART, authorization: `Bearer ${p.token}` },
      payload: fileBody(PNG_BYTES),
    });
    expect(res.statusCode, res.body).toBe(201);
    const body = res.json() as { item: Record<string, unknown> & { id: string }; reference: { id: string } };
    expect(Object.keys(body).sort()).toEqual(["item", "reference"]);
    expect(Object.keys(body.reference)).toEqual(["id"]);
    expect(body.item).toMatchObject({ id: expect.any(String), fileName: "a.png", mime: "image/png", size: PNG_BYTES.length });
    const listed = await mcpPost(app, rpc("tools/call", { name: "list_note_references", arguments: { note_id: o.noteId } }), { token: o.pat });
    expect(listed.json().result.structuredContent.references).toEqual([
      expect.objectContaining({ referenceId: body.reference.id, kind: "file", accessible: true, itemId: body.item.id }),
    ]);
  });

  it("viewer: forbidden (same message as upload); a read-only credential gets the SDK input error; nothing is issued", async () => {
    const { app, db } = await buildTestApp({ config });
    const owner = await ownerWithPat(db);
    const viewer = await seedUser(db);
    const { token } = await seedTokenForUser(db, viewer.id);
    await seedShare(db, owner.noteId, viewer.id, "viewer");
    expect((await call(app, token, { note_id: owner.noteId, purpose: "space_file_upload" })).structuredContent).toEqual({
      code: "forbidden",
      message: VIEWER_UPLOAD_MESSAGE,
    });
    const ro = await ownerWithPat(db, "notes:read");
    const refused = await call(app, ro.pat, { note_id: ro.noteId, purpose: "space_file_upload" });
    expect(refused.isError).toBe(true);
    expect(refused.structuredContent).toBeUndefined();
    expect(await rowCount(db)).toBe(0);
  });

  it("charges tokenWrite (limit:1 -> second issuance too_many_requests), not contentRead", async () => {
    const tokenWrite = new FixedWindowLimiter({ limit: 1, windowMs: 600_000 });
    const contentRead = new FixedWindowLimiter({ limit: 1, windowMs: 60_000 });
    const { app, db } = await buildTestApp({ config, limiters: freshLimiters({ tokenWrite, contentRead }) });
    const o = await ownerWithPat(db);
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "space_file_upload" })).isError).toBeUndefined();
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "space_file_upload" })).structuredContent).toEqual({
      code: "too_many_requests",
      message: "Too many writes with this credential right now. Wait a few minutes before writing again.",
    });
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "download" })).isError).toBeUndefined();
  });

  it("storage full: storage_quota_exceeded, nothing issued", async () => {
    const { app, db, uploadsDir } = await buildTestApp({ config });
    const o = await ownerWithPat(db);
    await giveUserQuota(db, o.userId, 1000);
    await seedAttachment(db, uploadsDir, o.noteId, o.userId, 1000, { noFile: true });
    // Storage comes first: with both full and 200 references, the space is what gets reported.
    await seedRefs(db, o.noteId, o.userId, MAX_NOTE_REFERENCES);
    const r = await call(app, o.pat, { note_id: o.noteId, purpose: "space_file_upload" });
    expect(r.structuredContent).toEqual({ code: "storage_quota_exceeded", message: storageFullVisibleMessage(1000, 1000), usedBytes: 1000, quotaBytes: 1000 });
    expect(await rowCount(db)).toBe(0);
  });

  it("200 references: issuance refused with reference_limit_reached; 199 is issued; attachment upload is not affected", async () => {
    const { app, db } = await buildTestApp({ config });
    const o = await ownerWithPat(db);
    await seedRefs(db, o.noteId, o.userId, MAX_NOTE_REFERENCES - 1);
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "space_file_upload" })).isError).toBeUndefined();
    await seedRefs(db, o.noteId, o.userId, 1);
    const before = await rowCount(db);
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "space_file_upload" })).structuredContent).toEqual({
      code: "reference_limit_reached",
      message: "This note already has 200 references. Remove one before adding another.",
    });
    expect(await rowCount(db)).toBe(before);
    expect((await call(app, o.pat, { note_id: o.noteId, purpose: "upload" })).isError).toBeUndefined();
  });

  it("5 unused upload tokens across both purposes → too_many_requests", async () => {
    const { app, db } = await buildTestApp({ config });
    const tooMany = { code: "too_many_requests", message: TOO_MANY_PENDING_MESSAGE };
    expect(TOO_MANY_PENDING_MESSAGE).toBe(
      "This credential already has 5 unused upload tokens (of either upload purpose). Use them, or wait for them to expire (within 10 minutes), before asking for another."
    );

    const mixed = await ownerWithPat(db);
    for (let i = 0; i < 4; i++) expect((await call(app, mixed.pat, { note_id: mixed.noteId, purpose: "upload" })).isError).toBeUndefined();
    expect((await call(app, mixed.pat, { note_id: mixed.noteId, purpose: "space_file_upload" })).isError).toBeUndefined();
    for (const purpose of ["upload", "space_file_upload"]) {
      expect((await call(app, mixed.pat, { note_id: mixed.noteId, purpose })).structuredContent, purpose).toEqual(tooMany);
    }

    const library = await ownerWithPat(db);
    for (let i = 0; i < 5; i++) expect((await call(app, library.pat, { note_id: library.noteId, purpose: "space_file_upload" })).isError).toBeUndefined();
    for (const purpose of ["upload", "space_file_upload"]) {
      expect((await call(app, library.pat, { note_id: library.noteId, purpose })).structuredContent, purpose).toEqual(tooMany);
    }
    expect((await call(app, library.pat, { note_id: library.noteId, purpose: "download" })).isError).toBeUndefined();

    // A used space_file_upload token frees its slot.
    const [row] = await db
      .select({ id: transferTokens.id })
      .from(transferTokens)
      .where(sql`${transferTokens.parentTokenId} = ${library.patId} and ${transferTokens.purpose} = 'space_file_upload'`)
      .limit(1);
    await db.update(transferTokens).set({ consumedAt: sql`now()` }).where(eq(transferTokens.id, row!.id));
    expect((await call(app, library.pat, { note_id: library.noteId, purpose: "upload" })).isError).toBeUndefined();
  });
});
