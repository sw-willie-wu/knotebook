import { lstat, opendir, unlink } from "node:fs/promises";
import path from "node:path";
import type { FastifyBaseLogger } from "fastify";
import { inArray } from "drizzle-orm";
import type { Db } from "../db/index.js";
import { spaceItems, uploads, userAvatars } from "../db/schema.js";

export const ORPHAN_SWEEP_INTERVAL_MS = 6 * 60 * 60_000;
export const ORPHAN_SWEEP_FIRST_DELAY_MS = 10 * 60_000;
/** Skips files an upload is still writing or whose row is not committed yet; anything older is safe to judge. Age is the later of mtime and ctime: a copy or rename keeps the source's mtime on Windows and macOS but always sets ctime. */
export const ORPHAN_SWEEP_GRACE_MS = 24 * 60 * 60_000;
export const ORPHAN_SWEEP_BATCH = 500;
/** More than half of the stored files without a record points at the wrong database (or a restored old backup), not at leftovers. */
export const ORPHAN_SWEEP_MAX_RATIO = 0.5;

/** Every stored file (attachment, library file, avatar original) is named by its row's id; anything else in the folder is not ours to delete. */
const STORED_NAME = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const MAX_FAILURE_LOGS = 5;

export interface OrphanSweeperDeps {
  db: Db;
  log: FastifyBaseLogger;
  uploadsDir: string;
  graceMs?: number;
  batchSize?: number;
  now?: () => number;
}

export interface OrphanSweepResult {
  scanned: number;
  orphans: number;
  deleted: number;
  failed: number;
  bytesFreed: number;
  /** Set when the run deleted nothing on purpose. */
  skipped?: "no_records" | "high_orphan_ratio";
}

export interface OrphanSweeper {
  runOnce(): Promise<OrphanSweepResult | null>;
  stop(): Promise<void>;
}

interface StoredFile {
  name: string;
  size: number;
  /** The later of mtime and ctime. */
  changedMs: number;
}

export function createOrphanSweeper(deps: OrphanSweeperDeps): OrphanSweeper {
  const graceMs = deps.graceMs ?? ORPHAN_SWEEP_GRACE_MS;
  const batchSize = deps.batchSize ?? ORPHAN_SWEEP_BATCH;
  const now = deps.now ?? Date.now;
  let running: Promise<OrphanSweepResult | null> | null = null;
  let stopping = false;

  /** Reads the folder as a stream so memory stays bounded by one batch; `isFile()` on a Dirent is false for symlinks and directories, and the lstat re-checks it. */
  async function* batches(): AsyncGenerator<StoredFile[]> {
    const dir = await opendir(deps.uploadsDir);
    let batch: StoredFile[] = [];
    for await (const entry of dir) {
      if (stopping) return;
      if (!entry.isFile() || !STORED_NAME.test(entry.name)) continue;
      try {
        const st = await lstat(path.join(deps.uploadsDir, entry.name));
        if (!st.isFile()) continue;
        batch.push({ name: entry.name, size: st.size, changedMs: Math.max(st.mtimeMs, st.ctimeMs) });
      } catch {
        // Removed since the listing (a normal delete or another instance).
        continue;
      }
      if (batch.length >= batchSize) {
        yield batch;
        batch = [];
      }
    }
    if (batch.length > 0) yield batch;
  }

  async function recordedIds(names: readonly string[]): Promise<Set<string>> {
    const [a, b, c] = await Promise.all([
      deps.db.select({ id: uploads.id }).from(uploads).where(inArray(uploads.id, names as string[])),
      deps.db.select({ id: spaceItems.id }).from(spaceItems).where(inArray(spaceItems.id, names as string[])),
      deps.db.select({ id: userAvatars.originalFile }).from(userAvatars).where(inArray(userAvatars.originalFile, names as string[])),
    ]);
    return new Set([...a, ...b, ...c].map(r => r.id));
  }

  async function orphansIn(batch: readonly StoredFile[]): Promise<StoredFile[]> {
    const t = now();
    const old = batch.filter(f => t - f.changedMs >= graceMs);
    if (old.length === 0) return [];
    const known = await recordedIds(old.map(f => f.name));
    return old.filter(f => !known.has(f.name));
  }

  async function anyRecord(): Promise<boolean> {
    const [a, b, c] = await Promise.all([
      deps.db.select({ id: uploads.id }).from(uploads).limit(1),
      deps.db.select({ id: spaceItems.id }).from(spaceItems).limit(1),
      deps.db.select({ id: userAvatars.id }).from(userAvatars).limit(1),
    ]);
    return a.length + b.length + c.length > 0;
  }

  async function round(): Promise<OrphanSweepResult> {
    const result: OrphanSweepResult = { scanned: 0, orphans: 0, deleted: 0, failed: 0, bytesFreed: 0 };

    // First pass only counts, so the guards can refuse before anything is deleted without holding every name in memory.
    for await (const batch of batches()) {
      result.scanned += batch.length;
      result.orphans += (await orphansIn(batch)).length;
    }
    if (result.orphans === 0) return result;

    if (!(await anyRecord())) {
      deps.log.warn({ scanned: result.scanned, orphans: result.orphans }, "Orphan file sweep: no upload, library file or avatar records found, deleting nothing (is the server pointed at the wrong database?)");
      return { ...result, skipped: "no_records" };
    }
    if (result.orphans / result.scanned > ORPHAN_SWEEP_MAX_RATIO) {
      deps.log.warn({ scanned: result.scanned, orphans: result.orphans }, "Orphan file sweep: an unusually high share of files has no record, deleting nothing (is the server pointed at the wrong database?)");
      return { ...result, skipped: "high_orphan_ratio" };
    }

    for await (const batch of batches()) {
      // Looked up again: the first pass may be long past for a big folder.
      for (const file of await orphansIn(batch)) {
        if (stopping) return result;
        try {
          await unlink(path.join(deps.uploadsDir, file.name));
          result.deleted += 1;
          result.bytesFreed += file.size;
        } catch (err) {
          if ((err as NodeJS.ErrnoException).code === "ENOENT") continue;
          result.failed += 1;
          if (result.failed <= MAX_FAILURE_LOGS) {
            deps.log.warn({ code: (err as NodeJS.ErrnoException).code, file: file.name }, "Orphan file sweep: could not delete a file");
          }
        }
      }
    }
    return result;
  }

  async function guarded(): Promise<OrphanSweepResult | null> {
    try {
      const result = await round();
      if (!result.skipped) {
        deps.log.info(
          { scanned: result.scanned, deleted: result.deleted, bytesFreed: result.bytesFreed, ...(result.failed > 0 ? { failed: result.failed } : {}) },
          "Orphan file sweep: scanned, deleted and freed",
        );
      }
      return result;
    } catch (err) {
      deps.log.warn({ name: (err as Error).name, code: (err as NodeJS.ErrnoException).code }, "Orphan file sweep failed");
      return null;
    }
  }

  return {
    // Overlapping runs (in this process) are skipped; across instances a concurrent run only races on unlink, and ENOENT is ignored.
    runOnce(): Promise<OrphanSweepResult | null> {
      if (running || stopping) return Promise.resolve(null);
      const p = guarded().finally(() => {
        running = null;
      });
      running = p;
      return p;
    },
    async stop(): Promise<void> {
      stopping = true;
      if (running) await running.catch(() => undefined);
    },
  };
}
