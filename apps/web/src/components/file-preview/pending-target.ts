export type PendingFileWhich = "upload" | "item";

/** Without a part, the file is only brought into view. */
export type PendingFileTarget = { noteId: string; file: { upload: string } | { item: string } } & (
  | { kind: "page" | "slide" | "sheet" | "section"; number: number }
  | { kind?: undefined; number?: undefined }
);

// Long enough for a first visit (lazy note page, collab sync); a target nobody took by then must not fire on a later visit.
export const PENDING_TARGET_MAX_AGE_MS = 15_000;
export const PENDING_TARGET_WAIT_MS = 5_000;

let current: { target: PendingFileTarget; at: number } | null = null;
const listeners = new Set<() => void>();

export function setPendingFileTarget(target: PendingFileTarget | null): void {
  current = target === null ? null : { target, at: Date.now() };
  for (const fn of listeners) fn();
}

export function takePendingFileTarget(noteId: string, which: PendingFileWhich): PendingFileTarget | null {
  if (current === null || current.target.noteId.toLowerCase() !== noteId.toLowerCase()) return null;
  if (("upload" in current.target.file ? "upload" : "item") !== which) return null;
  const { target, at } = current;
  current = null;
  return Date.now() - at > PENDING_TARGET_MAX_AGE_MS ? null : target;
}

export function hasPendingFileTarget(noteId: string, which: PendingFileWhich): boolean {
  if (current === null || current.target.noteId.toLowerCase() !== noteId.toLowerCase()) return false;
  if (("upload" in current.target.file ? "upload" : "item") !== which) return false;
  return Date.now() - current.at <= PENDING_TARGET_MAX_AGE_MS;
}

export function onPendingFileTarget(fn: () => void): () => void {
  listeners.add(fn);
  return () => {
    listeners.delete(fn);
  };
}
