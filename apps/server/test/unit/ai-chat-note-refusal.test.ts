import { expect, it } from "vitest";
import type { ErrorCode } from "@knotebook/shared";
import { refusalToHttp } from "../../src/ai/chat/notes/create.js";
import { FOLDER_NEEDS_EDIT_MESSAGE, NEW_NOTE_FOLDER_CROSS_SPACE_MESSAGE } from "../../src/mcp/folder-messages.js";

it.each<[ErrorCode, string, number, ErrorCode, string]>([
  ["not_found", "for a model", 404, "folder_not_found", "No folder with that id."],
  ["group_not_found", "for a model", 404, "group_not_found", "No group with that id."],
  ["forbidden", "for a model", 403, "forbidden", "Your role in this group can't create notes."],
  ["forbidden", FOLDER_NEEDS_EDIT_MESSAGE, 403, "forbidden", "Your role in this group can't put notes in folders."],
  ["server_busy", "for a model", 409, "server_busy", "The server is busy. Try again in a moment."],
  ["too_many_requests", "for a model", 429, "too_many_requests", "Too many writes. Wait a moment and try again."],
  ["internal", "for a model", 500, "internal", "Couldn't create the note."],
  ["invalid_body", "for a model", 400, "invalid_body", "This deployment cannot create a note with content."],
  ["invalid_body", NEW_NOTE_FOLDER_CROSS_SPACE_MESSAGE, 400, "folder_cross_space", "A note can't go into a folder in another space."],
  ["note_too_large", "Too large.", 413, "note_too_large", "Too large."],
  ["empty_content", "Empty.", 400, "empty_content", "Empty."],
  ["unsupported_block", "Not storable.", 400, "unsupported_block", "Not storable."],
])("a refusal %s (%s) becomes %i %s", (code, message, status, httpCode, httpMessage) => {
  expect(refusalToHttp({ code, message })).toEqual({ ok: false, status, code: httpCode, message: httpMessage });
});
