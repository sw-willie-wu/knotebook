import type { ChatNoteReason, ChatWriteMode, ChatWritingDto } from "@knotebook/shared";

/** `named`: the person's own question contains the group's name. */
export type AskedPlace = { kind: "own" } | { kind: "group"; canCreate: boolean; named: boolean } | { kind: "unknown" };

/** `mode` is the one sent with the question; `writing.mode` is only the person's default for new conversations and isn't looked at. */
export function decideNewNote(i: { writing: ChatWritingDto; mode: ChatWriteMode; place: AskedPlace }): { create: boolean; reason?: ChatNoteReason } {
  const { writing, mode, place } = i;
  if (place.kind === "unknown") return { create: false, reason: "group_unknown" };
  if (place.kind === "group" && !place.canCreate) return { create: false, reason: "group_no_create" };
  const choice = mode === "custom" ? (place.kind === "group" ? writing.newGroupNote : writing.newOwnNote) : mode;
  // Compared with "auto" rather than "ask", so that a value this version doesn't know never writes.
  if (choice !== "auto") return { create: false };
  if (place.kind === "group") {
    if (!writing.groupsAutomatic) return { create: false, reason: "site_off" };
    if (!place.named) return { create: false, reason: "group_not_named" };
  }
  return { create: true };
}
