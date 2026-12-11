import { MAX_NOTE_REFERENCES, MAX_SPACE_LINKS } from "@knotebook/shared";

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
export const LIBRARY_SPACE_NOT_FOUND_MESSAGE = "No space with that id.";
export const LIBRARY_UPLOAD_FORBIDDEN_MESSAGE = "You can't add files to this space's library.";
