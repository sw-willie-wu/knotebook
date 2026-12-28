import { randomUUID } from "node:crypto";
import { stat } from "node:fs/promises";
import type { FastifyBaseLogger } from "fastify";
import { and, eq, inArray } from "drizzle-orm";
import type { CopiedFileRef } from "@knotebook/shared";
import type { Db } from "../db/index.js";
import { pgErrorSummary } from "../db/pg-errors.js";
import type { DbOrTx } from "../db/tx.js";
import { spaceItems } from "../db/schema.js";
import type { FixedWindowLimiter } from "../http/rate-limit.js";
import { TxAbort } from "../http/tx-abort.js";
import { UUID_RE } from "../notes/service.js";
import type { StorageSpace } from "../storage/space.js";
import { StorageQuotaExceeded } from "../storage/tx/quota.js";
import { readSpaceUsage } from "../storage/usage.js";
import { linkStoredFile } from "../uploads/link-file.js";
import { deleteUploadFilesAnyName, uploadFilePath } from "../uploads/service.js";
import { libraryAccess } from "./access.js";
import { loadCopyCandidates, type CopyCandidate } from "./copy-candidates.js";
import { LIBRARY_FORBIDDEN_MESSAGE } from "./messages.js";
import type { ReferenceActor } from "./tx/write.js";

export interface ReferenceCopyDeps { db: Db; uploadsDir: string; log: FastifyBaseLogger; uploadLimiter: FixedWindowLimiter }

/** What a move or copy is given when the person asked for its references to come along. */
export interface CopyReferencesInput {
  reuse: readonly CopiedFileRef[];
  actor: ReferenceActor;
}

export interface PreparedReferenceCopies {
  target: StorageSpace;
  /** On disk under `toItemId`; no row yet. */
  files: ReadonlyArray<CopiedFileRef>;
  /** Validated once; checked again under the lock. */
  reuse: ReadonlyArray<CopiedFileRef>;
  /** Items whose source file isn't on disk; their references stay as they are. */
  missing: readonly string[];
}

export type PrepareOutcome =
  | { kind: "ready"; prepared: PreparedReferenceCopies }
  | { kind: "aborted"; err: TxAbort }
  | { kind: "upload_rate_limited" };

/** 404 has the text of a group that doesn't exist, so a non-member can't tell the two apart. */
export async function targetLibraryRefusal(db: DbOrTx, userId: string, target: StorageSpace): Promise<TxAbort | null> {
  const access = await libraryAccess(db, userId, target);
  if (access === "not_found") return new TxAbort(404, "group_not_found", "No group with that id.");
  if (access === "forbidden") return new TxAbort(403, "forbidden", LIBRARY_FORBIDDEN_MESSAGE);
  return null;
}

/** The pairs that may stand in for a new copy; the first valid pair of each source wins, the rest are dropped without a word. */
export async function reusableCopies(
  db: DbOrTx,
  input: { pairs: readonly CopiedFileRef[]; candidates: readonly CopyCandidate[]; userId: string; target: StorageSpace },
): Promise<CopiedFileRef[]> {
  const sources = new Map(input.candidates.filter(c => c.kind === "file" && c.state === "copy").map(c => [c.itemId, c]));
  const pairs = input.pairs
    .filter(p => UUID_RE.test(p.fromItemId) && UUID_RE.test(p.toItemId))
    .map(p => ({ fromItemId: p.fromItemId.toLowerCase(), toItemId: p.toItemId.toLowerCase() }))
    .filter(p => sources.has(p.fromItemId));
  if (pairs.length === 0) return [];
  const rows = await db
    .select({ id: spaceItems.id, mime: spaceItems.mime, size: spaceItems.size, fileName: spaceItems.fileName })
    .from(spaceItems)
    .where(and(
      inArray(spaceItems.id, pairs.map(p => p.toItemId)),
      eq(spaceItems.kind, "file"),
      eq(spaceItems.createdBy, input.userId),
      input.target.kind === "user" ? eq(spaceItems.ownerId, input.target.id) : eq(spaceItems.groupId, input.target.id),
    ));
  const targets = new Map(rows.map(r => [r.id, r]));
  const out = new Map<string, CopiedFileRef>();
  // One copy can't stand in for two sources: the note would lose one of its references as a duplicate.
  const used = new Set<string>();
  for (const p of pairs) {
    const from = sources.get(p.fromItemId)!;
    const to = targets.get(p.toItemId);
    if (out.has(p.fromItemId) || used.has(p.toItemId) || to === undefined) continue;
    if (to.mime !== from.mime || to.size !== from.size || to.fileName !== from.fileName) continue;
    used.add(p.toItemId);
    out.set(p.fromItemId, p);
  }
  return [...out.values()];
}

/** Any other stat error counts as present: linking it then fails and the whole request is refused. */
async function onDisk(uploadsDir: string, id: string): Promise<boolean> {
  try {
    await stat(uploadFilePath(uploadsDir, id));
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code !== "ENOENT";
  }
}

/**
 * The caller has checked that `userId` can read the note. Runs before the transaction so no lock or connection is held while files are linked or,
 * on a volume without hard links, copied. Every refusal comes before the first file is made; when this throws, the files already made are removed.
 */
export async function prepareReferenceCopies(
  deps: ReferenceCopyDeps,
  input: {
    noteId: string;
    userId: string;
    target: StorageSpace;
    reuse: readonly CopiedFileRef[];
    /** What the caller adds to the same room check and the same single limiter charge. */
    attachments: { bytes: number; uploads: number };
  },
): Promise<PrepareOutcome> {
  const target: StorageSpace = { ...input.target, id: input.target.id.toLowerCase() };
  const refusal = await targetLibraryRefusal(deps.db, input.userId, target);
  if (refusal !== null) return { kind: "aborted", err: refusal };

  const candidates = await loadCopyCandidates(deps.db, { noteIds: [input.noteId.toLowerCase()], userId: input.userId, target });
  const reuse = await reusableCopies(deps.db, { pairs: input.reuse, candidates, userId: input.userId, target });
  const reused = new Set(reuse.map(p => p.fromItemId));
  const wanted = new Map(candidates.filter(c => c.kind === "file" && c.state === "copy" && !reused.has(c.itemId)).map(c => [c.itemId, c.size ?? 0]));

  const missing: string[] = [];
  const present: string[] = [];
  let incoming = input.attachments.bytes;
  for (const [id, size] of wanted) {
    if (await onDisk(deps.uploadsDir, id)) {
      present.push(id);
      incoming += size;
    } else missing.push(id);
  }
  if (incoming > 0) {
    const usage = await readSpaceUsage(deps.db, target);
    if (usage !== null && usage.quotaBytes !== null && usage.usedBytes + incoming > usage.quotaBytes) {
      return { kind: "aborted", err: new StorageQuotaExceeded(target, usage.usedBytes, usage.quotaBytes, incoming) };
    }
  }
  if (!deps.uploadLimiter.consumeMany(input.userId, present.length + input.attachments.uploads)) return { kind: "upload_rate_limited" };

  const files: CopiedFileRef[] = [];
  try {
    for (const fromItemId of present) {
      const toItemId = randomUUID();
      if ((await linkStoredFile(deps.uploadsDir, fromItemId, toItemId)) === "stored") files.push({ fromItemId, toItemId });
      else missing.push(fromItemId);
    }
  } catch (err) {
    await deleteUploadFilesAnyName(deps.uploadsDir, files.map(f => f.toItemId), deps.log);
    throw err;
  }
  return { kind: "ready", prepared: { target, files, reuse, missing } };
}

// Node's own five-character codes (EPIPE, E2BIG) start with E; no SQLSTATE class does.
const SQLSTATE = /^(?!E)(?=.*\d)[0-9A-Z]{5}$/;

/** Classes 08 and 57 (connection and shutdown errors) can arrive from the server or a pooler while COMMIT is running, so the rows may be there. */
function transactionSurelyFailed(err: unknown): boolean {
  if (err instanceof TxAbort) return true;
  const { code } = pgErrorSummary(err);
  return code !== null && SQLSTATE.test(code) && !/^(08|57)/.test(code);
}

/** For an error thrown by the transaction. When its outcome is unknown the files stay, so a committed row can't lose its file; the orphan sweep collects them if there is no row. */
export async function discardNewFiles(deps: Pick<ReferenceCopyDeps, "uploadsDir" | "log">, ids: readonly string[], err: unknown): Promise<void> {
  if (ids.length === 0) return;
  if (!transactionSurelyFailed(err)) {
    deps.log.warn({ files: ids.length }, "The transaction's outcome is unknown: the files made for it are left to the orphan sweep");
    return;
  }
  await deleteUploadFilesAnyName(deps.uploadsDir, ids, deps.log);
}

export async function discardPreparedFiles(deps: Pick<ReferenceCopyDeps, "uploadsDir" | "log">, prepared: PreparedReferenceCopies, err: unknown): Promise<void> {
  await discardNewFiles(deps, prepared.files.map(f => f.toItemId), err);
}
