import { randomUUID } from "node:crypto";
import { existsSync, mkdirSync, mkdtempSync, renameSync, rmSync, symlinkSync, utimesSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import pino from "pino";
import type { FastifyBaseLogger } from "fastify";
import type { Db } from "../src/db/index.js";
import { createOrphanSweeper, ORPHAN_SWEEP_GRACE_MS } from "../src/uploads/orphan-sweep.js";
import { seedNote, seedUser } from "./group-helpers.js";
import { seedAvatarRow } from "./avatar-helpers.js";
import { buildTestApp } from "./helpers.js";
import { seedAttachment, seedSpaceItem } from "./storage-helpers.js";

const silent = pino({ level: "silent" }) as unknown as FastifyBaseLogger;

function loggerSpy() {
  const warn = vi.fn();
  const info = vi.fn();
  return { log: { warn, info, error: vi.fn() } as unknown as FastifyBaseLogger, warn, info };
}

/**
 * The sweep judges age by the later of mtime and ctime, and ctime cannot be set, so a file written now is always "new" to the real clock.
 * Tests therefore run the sweep on a clock this far ahead (`sweep`) and date files against it (`put`).
 */
const CLOCK_SHIFT_MS = 30 * 3600_000;
const shifted = () => Date.now() + CLOCK_SHIFT_MS;
const sweep = (deps: Omit<Parameters<typeof createOrphanSweeper>[0], "now">) => createOrphanSweeper({ ...deps, now: shifted });

/** Writes a file named `name` with `size` bytes, last modified `ageHours` ago on the shifted clock. */
function put(dir: string, name: string, ageHours: number, size = 10): string {
  const p = path.join(dir, name);
  writeFileSync(p, Buffer.alloc(size, 0x41));
  const t = (shifted() - ageHours * 3600_000) / 1000;
  utimesSync(p, t, t);
  return p;
}

/** One record of each kind, each with its file, so the "no records" guard is off; `extra` more uploads keep the orphan ratio low when a test plants many orphans. */
async function seedRecords(db: Db, uploadsDir: string, extra = 0) {
  const owner = await seedUser(db);
  const note = await seedNote(db, { ownerId: owner.id });
  const upload = await seedAttachment(db, uploadsDir, note.id, owner.id, 12);
  const item = await seedSpaceItem(db, { kind: "user", id: owner.id }, { size: 5 });
  const avatarRow = await seedAvatarRow(db, { userId: owner.id, originalSize: 5, displaySize: 5 });
  const { rows } = await db.$client.query<{ original_file: string }>(`select original_file from user_avatars where id = $1`, [avatarRow]);
  const avatar = rows[0]!.original_file;
  put(uploadsDir, item, 1);
  put(uploadsDir, avatar, 1);
  for (let i = 0; i < extra; i++) await seedAttachment(db, uploadsDir, note.id, owner.id, 12);
  return { upload, item, avatar };
}

const old = (dir: string, name: string) => put(dir, name, 30);

describe("orphan file sweep scheduling", () => {
  /** A real app whose log lines are collected; every finished sweep logs the "scanned, deleted and freed" line. */
  async function appWithLog(overrides: Parameters<typeof buildTestApp>[0]) {
    const lines: string[] = [];
    const stream = { write: (line: string) => void lines.push(line) };
    const built = await buildTestApp({ orphanSweepFirstDelayMs: 50, orphanSweepIntervalMs: 50, ...overrides }, { logger: { level: "info", stream } });
    const sweeps = () => lines.filter(l => l.includes("Orphan file sweep: scanned")).length;
    return { ...built, sweeps };
  }

  it("startOrphanSweep -> sweeps run on the timers, and stop once app.close() has returned", async () => {
    const { app, db, uploadsDir, sweeps } = await appWithLog({ startOrphanSweep: true });
    await seedRecords(db, uploadsDir);
    await expect.poll(sweeps, { timeout: 5_000 }).toBeGreaterThanOrEqual(2);
    await app.close();
    const after = sweeps();
    await new Promise(r => setTimeout(r, 300));
    expect(sweeps()).toBe(after);
  });

  it("without startOrphanSweep -> nothing scheduled", async () => {
    const { app, sweeps } = await appWithLog({});
    await new Promise(r => setTimeout(r, 300));
    expect(sweeps()).toBe(0);
    await app.close();
  });
});

describe("orphan file sweep", () => {
  it("deletes an old orphan, keeps a young one and files with an upload, library or avatar record", async () => {
    const { db, uploadsDir } = await buildTestApp();
    const { upload, item, avatar } = await seedRecords(db, uploadsDir);
    const itemPath = old(uploadsDir, item);
    const avatarPath = old(uploadsDir, avatar);
    const uploadPath = path.join(uploadsDir, upload);
    utimesSync(uploadPath, shifted() / 1000 - 30 * 3600, shifted() / 1000 - 30 * 3600);
    const orphan = old(uploadsDir, randomUUID());
    const young = put(uploadsDir, randomUUID(), 1);
    const tmp = old(uploadsDir, `${randomUUID()}.tmp`);

    const { log, info } = loggerSpy();
    const result = await sweep({ db, log, uploadsDir }).runOnce();

    expect(result).toMatchObject({ scanned: 5, orphans: 1, deleted: 1, bytesFreed: 10 });
    expect(existsSync(orphan)).toBe(false);
    for (const p of [young, itemPath, avatarPath, uploadPath, tmp]) expect(existsSync(p), p).toBe(true);
    expect(info).toHaveBeenCalledTimes(1);
    expect(info.mock.calls[0]![0]).toMatchObject({ scanned: 5, deleted: 1, bytesFreed: 10 });
  });

  it("uses the grace period boundary and a custom grace", async () => {
    const { db, uploadsDir } = await buildTestApp();
    await seedRecords(db, uploadsDir);
    const justUnder = put(uploadsDir, randomUUID(), ORPHAN_SWEEP_GRACE_MS / 3600_000 - 0.5);
    const justOver = put(uploadsDir, randomUUID(), ORPHAN_SWEEP_GRACE_MS / 3600_000 + 0.5);
    await sweep({ db, log: silent, uploadsDir }).runOnce();
    expect(existsSync(justUnder)).toBe(true);
    expect(existsSync(justOver)).toBe(false);
    await sweep({ db, log: silent, uploadsDir, graceMs: 60_000 }).runOnce();
    expect(existsSync(justUnder)).toBe(false);
  });

  it("deletes nothing and warns when there are no records at all", async () => {
    const { db, uploadsDir } = await buildTestApp();
    const orphan = old(uploadsDir, randomUUID());
    const { log, warn, info } = loggerSpy();
    const result = await sweep({ db, log, uploadsDir }).runOnce();
    expect(result?.skipped).toBe("no_records");
    expect(existsSync(orphan)).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(info).not.toHaveBeenCalled();
  });

  it("deletes nothing and warns when the orphan ratio is abnormally high", async () => {
    const { db, uploadsDir } = await buildTestApp();
    await seedRecords(db, uploadsDir);
    const orphans = Array.from({ length: 12 }, () => old(uploadsDir, randomUUID()));
    const { log, warn } = loggerSpy();
    const result = await sweep({ db, log, uploadsDir }).runOnce();
    expect(result?.skipped).toBe("high_orphan_ratio");
    expect(orphans.every(p => existsSync(p))).toBe(true);
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("applies the ratio guard however few orphans there are", async () => {
    const { db, uploadsDir } = await buildTestApp();
    await seedRecords(db, uploadsDir);
    const orphans = Array.from({ length: 5 }, () => old(uploadsDir, randomUUID()));
    const result = await sweep({ db, log: silent, uploadsDir }).runOnce();
    expect(result?.skipped).toBe("high_orphan_ratio");
    expect(orphans.every(p => existsSync(p))).toBe(true);
  });

  it("leaves directories, symlinks (and their targets) and names that are not ids alone", async () => {
    const { db, uploadsDir } = await buildTestApp();
    const { upload } = await seedRecords(db, uploadsDir);
    const outside = mkdtempSync(path.join(tmpdir(), "orphan-outside-"));
    onTestFinished(() => rmSync(outside, { recursive: true, force: true }));
    const target = old(outside, "target");
    const link = path.join(uploadsDir, randomUUID());
    symlinkSync(target, link);
    const dirName = path.join(uploadsDir, randomUUID());
    mkdirSync(dirName);
    const inner = old(dirName, randomUUID());
    const stray = old(uploadsDir, "notes.txt");
    const upper = old(uploadsDir, randomUUID().toUpperCase());
    const orphan = old(uploadsDir, randomUUID());

    const result = await sweep({ db, log: silent, uploadsDir }).runOnce();
    expect(result?.deleted).toBe(1);
    expect(existsSync(orphan)).toBe(false);
    for (const p of [target, link, dirName, inner, stray, upper, path.join(uploadsDir, upload)]) expect(existsSync(p), p).toBe(true);
  });

  it("keeps a file that was renamed or copied into place just now even though its mtime is old (Windows and macOS keep the source's mtime)", async () => {
    const { db, uploadsDir } = await buildTestApp();
    await seedRecords(db, uploadsDir);
    // Real clock on purpose: the rename sets a ctime of "now", and the old mtime stays.
    const staged = put(uploadsDir, `${randomUUID()}.tmp`, 30 * 24);
    const t = (Date.now() - 3 * 24 * 3600_000) / 1000;
    utimesSync(staged, t, t);
    const final = path.join(uploadsDir, randomUUID());
    renameSync(staged, final);
    const result = await createOrphanSweeper({ db, log: silent, uploadsDir }).runOnce();
    expect(result?.deleted).toBe(0);
    expect(existsSync(final)).toBe(true);
  });

  it("keeps going when one file cannot be deleted", async () => {
    const { db, uploadsDir } = await buildTestApp();
    await seedRecords(db, uploadsDir, 4);
    const stuck = randomUUID();
    const stuckPath = old(uploadsDir, stuck);
    const other = old(uploadsDir, randomUUID());
    const fs = await import("node:fs/promises");
    const real = fs.unlink;
    vi.resetModules();
    vi.doMock("node:fs/promises", async orig => ({
      ...(await orig<typeof import("node:fs/promises")>()),
      unlink: (p: string) => (p === stuckPath ? Promise.reject(Object.assign(new Error("denied"), { code: "EPERM" })) : real(p)),
    }));
    try {
      const mod = await import("../src/uploads/orphan-sweep.js");
      const { log, warn, info } = loggerSpy();
      const result = await mod.createOrphanSweeper({ db, log, uploadsDir, now: shifted }).runOnce();
      expect(result).toMatchObject({ deleted: 1, failed: 1 });
      expect(existsSync(other)).toBe(false);
      expect(existsSync(stuckPath)).toBe(true);
      expect(warn).toHaveBeenCalledTimes(1);
      expect(info.mock.calls[0]![0]).toMatchObject({ deleted: 1, failed: 1 });
    } finally {
      vi.doUnmock("node:fs/promises");
      vi.resetModules();
    }
  });

  it("works through more than one batch and never throws when the folder is missing", async () => {
    const { db, uploadsDir } = await buildTestApp();
    await seedRecords(db, uploadsDir, 8);
    const orphans = Array.from({ length: 7 }, () => old(uploadsDir, randomUUID()));
    const result = await sweep({ db, log: silent, uploadsDir, batchSize: 2 }).runOnce();
    expect(result?.deleted).toBe(7);
    expect(orphans.some(p => existsSync(p))).toBe(false);

    const { log, warn } = loggerSpy();
    expect(await sweep({ db, log, uploadsDir: path.join(uploadsDir, "missing") }).runOnce()).toBeNull();
    expect(warn).toHaveBeenCalledTimes(1);
  });

  it("skips a run that overlaps another one", async () => {
    const { db, uploadsDir } = await buildTestApp();
    await seedRecords(db, uploadsDir);
    const sweeper = sweep({ db, log: silent, uploadsDir });
    const [a, b] = await Promise.all([sweeper.runOnce(), sweeper.runOnce()]);
    expect([a, b].filter(r => r === null)).toHaveLength(1);
  });
});

