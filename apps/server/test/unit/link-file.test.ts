import { mkdtemp, readFile, readdir, rm, stat, unlink, utimes, writeFile, copyFile, link } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { constants } from "node:fs";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { linkStoredFile, type LinkFileOps } from "../../src/uploads/link-file.js";
import { sweepUploadTemps, UPLOAD_TEMP_MAX_AGE_MS } from "../../src/uploads/service.js";

const FROM = "00000000-0000-4000-8000-000000000001";
const TO = "00000000-0000-4000-8000-000000000002";
const failWith = (code: string) => async () => { throw Object.assign(new Error(code), { code }); };

describe("linkStoredFile", () => {
  let dir: string;
  beforeEach(async () => {
    dir = await mkdtemp(path.join(os.tmpdir(), "kn-link-"));
    await writeFile(path.join(dir, FROM), "bytes");
  });
  afterEach(() => rm(dir, { recursive: true, force: true }));

  it("gives the bytes a second name without copying them, and that name stays readable after the first is deleted", async () => {
    const copied: string[] = [];
    const ops: LinkFileOps = { link, copyFile: async (from, to, mode) => { copied.push(to); await copyFile(from, to, mode); } };
    expect(await linkStoredFile(dir, FROM, TO, ops)).toBe("stored");
    expect(copied).toEqual([]);
    expect((await readdir(dir)).sort()).toEqual([FROM, TO]);
    expect((await stat(path.join(dir, TO))).ino).toBe((await stat(path.join(dir, FROM))).ino);
    await unlink(path.join(dir, FROM));
    expect(await readFile(path.join(dir, TO), "utf8")).toBe("bytes");
  });

  it("the start-up temp sweep can't take the new name for an old leftover, although a link keeps the source's old mtime", async () => {
    const old = new Date(Date.now() - 48 * 3_600_000);
    await utimes(path.join(dir, FROM), old, old);
    const swept: number[] = [];
    // Another instance starting right after the file was made.
    const ops: LinkFileOps = {
      copyFile,
      link: async (from, to) => {
        await link(from, to);
        swept.push(await sweepUploadTemps(dir, { olderThanMs: UPLOAD_TEMP_MAX_AGE_MS, log: { warn: () => {} } }));
      },
    };
    expect(await linkStoredFile(dir, FROM, TO, ops)).toBe("stored");
    expect(swept).toEqual([0]);
    expect(await readFile(path.join(dir, TO), "utf8")).toBe("bytes");
  });

  for (const code of ["EXDEV", "EPERM"]) {
    it(`falls back to a copy under the temp name, then renames it, when linking fails with ${code}`, async () => {
      const calls: Array<{ to: string; mode: number | undefined }> = [];
      const ops: LinkFileOps = {
        link: failWith(code),
        copyFile: async (from, to, mode) => { calls.push({ to: path.basename(to), mode }); await copyFile(from, to, mode); },
      };
      expect(await linkStoredFile(dir, FROM, TO, ops)).toBe("stored");
      expect(calls).toEqual([{ to: `${TO}.tmp`, mode: constants.COPYFILE_FICLONE }]);
      expect((await readdir(dir)).sort()).toEqual([FROM, TO]);
      await unlink(path.join(dir, FROM));
      expect(await readFile(path.join(dir, TO), "utf8")).toBe("bytes");
    });
  }

  it("a source that isn't on disk is missing, with or without hard links", async () => {
    await unlink(path.join(dir, FROM));
    expect(await linkStoredFile(dir, FROM, TO)).toBe("missing");
    expect(await linkStoredFile(dir, FROM, TO, { link: failWith("EPERM"), copyFile })).toBe("missing");
    expect(await readdir(dir)).toEqual([]);
  });

  it("a copy that fails part-way is thrown and leaves neither name behind", async () => {
    const ops: LinkFileOps = {
      link: failWith("EXDEV"),
      copyFile: async (_from, to) => {
        await writeFile(to, "by");
        await failWith("ENOSPC")();
      },
    };
    await expect(linkStoredFile(dir, FROM, TO, ops)).rejects.toMatchObject({ code: "ENOSPC" });
    expect(await readdir(dir)).toEqual([FROM]);
  });
});
