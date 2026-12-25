import { describe, expect, it } from "vitest";
import { readOpenChat } from "./note-page-controls";

const ID = "1a2b3c4d-1111-4111-8111-abcdefabcdef";

describe("readOpenChat", () => {
  it("returns the id lower-cased", () => {
    expect(readOpenChat({ openChat: ID.toUpperCase() })).toBe(ID);
    expect(readOpenChat({ openChat: ID, openReferences: true })).toBe(ID);
  });

  it.each([
    ["not a UUID", { openChat: "not-a-uuid" }],
    ["a UUID with more around it", { openChat: ` ${ID}` }],
    ["a number", { openChat: 42 }],
    ["no such key", { openReferences: true }],
    ["null", null],
    ["undefined", undefined],
    ["a string", ID],
    ["an array", [ID]],
    ["upper-case, not a UUID", { openChat: "NOT-A-UUID" }],
    ["a UUID with a trailing newline", { openChat: `${ID}\n` }],
  ])("%s reads as absent", (_name, state) => {
    expect(readOpenChat(state)).toBeNull();
  });
});
