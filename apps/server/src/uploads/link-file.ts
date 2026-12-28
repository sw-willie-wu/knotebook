import { constants } from "node:fs";
import { copyFile, link, rename, unlink } from "node:fs/promises";
import { uploadFilePath, uploadTempPath } from "./service.js";

export interface LinkFileOps {
  link: (from: string, to: string) => Promise<void>;
  copyFile: (from: string, to: string, mode?: number) => Promise<void>;
}

const isMissing = (err: unknown): boolean => (err as NodeJS.ErrnoException).code === "ENOENT";

/**
 * Two names may share the same bytes only because a stored file is never written after it is in place, and deleting a row unlinks its own name.
 * Linked straight to the final name: a hard link keeps the source's mtime, so under `.tmp` another instance's start-up sweep could take it for
 * an old leftover. "missing" = the source isn't on disk. When this throws, nothing is left under either name of `toId`.
 */
export async function linkStoredFile(uploadsDir: string, fromId: string, toId: string, ops: LinkFileOps = { link, copyFile }): Promise<"stored" | "missing"> {
  const from = uploadFilePath(uploadsDir, fromId);
  const to = uploadFilePath(uploadsDir, toId);
  try {
    await ops.link(from, to);
    return "stored";
  } catch (err) {
    if (isMissing(err)) return "missing";
  }
  // Volumes without hard links (some network mounts, exFAT) and files owned by another user refuse the link.
  const temp = uploadTempPath(uploadsDir, toId);
  try {
    await ops.copyFile(from, temp, constants.COPYFILE_FICLONE);
    await rename(temp, to);
    return "stored";
  } catch (err) {
    await unlink(temp).catch(() => undefined);
    if (isMissing(err)) return "missing";
    throw err;
  }
}
