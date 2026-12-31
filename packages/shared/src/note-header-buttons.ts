/** In the order the settings page and the ⋮ menu list them. Must match the check `users_note_header_buttons_chk` in apps/server/src/db/schema.ts. */
export const NOTE_HEADER_BUTTONS = [
  "favorite",
  "width",
  "copy_link",
  "add_tag",
  "present",
  "compare",
  "ai_edits",
  "export",
  "move_to",
  "copy_to",
] as const;

export type NoteHeaderButton = (typeof NOTE_HEADER_BUTTONS)[number];

/** Must match the column default of `users.note_header_buttons`. */
export const DEFAULT_NOTE_HEADER_BUTTONS: readonly NoteHeaderButton[] = ["favorite", "width"];
