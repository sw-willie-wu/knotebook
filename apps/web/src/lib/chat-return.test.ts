import { describe, expect, it } from "vitest";
import { chatPlace, readFromChat, rememberChatPlace } from "./chat-return";

const ID = "1a2b3c4d-1111-4111-8111-abcdefabcdef";
const source = (key: string) => ({ id: ID, key, idx: 3 });

describe("readFromChat", () => {
  it("names the conversation while its history entry is one this page has shown", () => {
    // What a reload leaves behind: the state, without the memory of the entry.
    expect(readFromChat({ fromChat: source("k1") })).toBeNull();
    rememberChatPlace("k1", null);
    expect(readFromChat({ fromChat: source("k1"), canonicalizedFrom: "/notes/x" })).toEqual(source("k1"));
  });

  it.each([
    ["null", null],
    ["undefined", undefined],
    ["a string", ID],
    ["no such key", { openChat: ID }],
    ["only an id", { fromChat: ID }],
    ["an id that isn't a string", { fromChat: { id: 1, key: "known", idx: 1 } }],
    ["an index that isn't a number", { fromChat: { id: ID, key: "known", idx: "1" } }],
  ])("%s reads as absent", (_name, state) => {
    rememberChatPlace("known", null);
    expect(readFromChat(state)).toBeNull();
  });
});

describe("chatPlace", () => {
  it("is where the entry was left, and null for the end or an entry never shown", () => {
    expect(chatPlace("k2")).toBeNull();
    rememberChatPlace("k2", 420);
    expect(chatPlace("k2")).toBe(420);
    rememberChatPlace("k2", null);
    expect(chatPlace("k2")).toBeNull();
  });
});
