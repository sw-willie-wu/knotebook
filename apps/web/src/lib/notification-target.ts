import type { NotificationDto } from "@knotebook/shared";

export function notificationTarget(n: NotificationDto): string | null {
  if (!n.canOpen || n.noteId === null) return null;
  const note = `/notes/${encodeURIComponent(n.noteId)}`;
  if (n.kind === "note_shared" || n.kind === "note_access_removed") return note;
  if (n.kind === "upload_finished") return n.blockId === null ? null : `${note}#b-${n.blockId}`;
  return n.commentId === null ? null : `${note}?comment=${encodeURIComponent(n.commentId)}`;
}
