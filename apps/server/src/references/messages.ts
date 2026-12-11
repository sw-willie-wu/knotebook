import { LINK_TITLE_MAX, LINK_URL_MAX, MAX_NOTE_REFERENCES, MAX_SPACE_LINKS, type NormalizeLinkUrlResult } from "@knotebook/shared";
import { GROUP_NOT_FOUND_MESSAGE } from "../groups/queries.js";

export const SPACE_ITEM_NOT_FOUND_MESSAGE = "Space item not found.";
export const SPACE_ITEM_FORBIDDEN_MESSAGE = "You can't read this space item.";
export const REFERENCE_NOTE_NOT_FOUND_MESSAGE = "No note with that id.";
export const REFERENCE_TARGET_NOTE_NOT_FOUND_MESSAGE = REFERENCE_NOTE_NOT_FOUND_MESSAGE;
export const REFERENCE_TARGET_ITEM_NOT_FOUND_MESSAGE = "No item with that id.";
export const REFERENCE_NOT_FOUND_MESSAGE = "No reference with that id.";
export const REFERENCE_EDIT_FORBIDDEN_MESSAGE = "You don't have edit access to this note.";
export const REFERENCE_LIMIT_MESSAGE = `This note already has ${MAX_NOTE_REFERENCES} references. Remove one before adding another.`;
export const LINK_LIMIT_MESSAGE = `This space already has ${MAX_SPACE_LINKS.toLocaleString("en-US")} links. Remove one before adding another.`;
export const REFERENCE_BUSY_MESSAGE = "The server is busy. Try again in a moment.";
// A personal space row can only be missing for a deleted user, who has no session; group library routes answer a missing group, a non-member and a lost membership alike.
export const LIBRARY_SPACE_NOT_FOUND_MESSAGE = GROUP_NOT_FOUND_MESSAGE;
export const LIBRARY_UPLOAD_FORBIDDEN_MESSAGE = "You can't add files to this space's library.";
export const LIBRARY_FORBIDDEN_MESSAGE = "Your role in this group can't use its library.";
export const SPACE_ITEM_DELETE_FORBIDDEN_MESSAGE = "You can't delete this item.";
export const SPACE_ITEM_NOT_A_LINK_MESSAGE = "Only links have a title.";
export const SPACE_FILE_NOT_FOUND_MESSAGE = "No file with that id.";
export const SPACE_FILE_FORBIDDEN_MESSAGE = "You don't have access to this file.";
export const INVALID_CURSOR_MESSAGE = "The cursor is invalid. Start again from the first page.";
export const INVALID_LINK_TITLE_MESSAGE = `Link titles can be at most ${LINK_TITLE_MAX} characters and can't contain NUL or unpaired surrogate characters.`;
export const TOO_MANY_READS_MESSAGE = "Too many reads. Wait a moment and try again.";
export const TOO_MANY_WRITES_MESSAGE = "Too many writes. Wait a moment and try again.";
export const TOO_MANY_REQUESTS_MESSAGE = "Too many requests. Wait a moment and try again.";

export function invalidLinkUrlMessage(reason: Extract<NormalizeLinkUrlResult, { ok: false }>["reason"]): string {
  switch (reason) {
    case "invalid":
      return "That isn't a valid web address.";
    case "scheme":
      return "Only http and https links can be added.";
    case "credentials":
      return "Links can't contain a user name or password.";
    case "too_long":
      return `Links can be at most ${LINK_URL_MAX.toLocaleString("en-US")} characters.`;
  }
}
