import { createElement, type ReactNode } from "react";
import { renderHook } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { ChatHolderContext, createChatHolder, useChatHolder } from "./chat-holder";

describe("chat holder", () => {
  it("a new holder carries the user id, with no store and no abort yet", () => {
    expect(createChatHolder("u1")).toEqual({ userId: "u1", store: null, abortRunning: null });
  });

  it("each call makes a separate holder", () => {
    expect(createChatHolder("u1")).not.toBe(createChatHolder("u1"));
  });

  it("without a provider, useChatHolder gives a holder with no user", () => {
    const { result } = renderHook(() => useChatHolder());
    expect(result.current.userId).toBeNull();
  });

  it("the holder used without a provider can't be given a store", () => {
    const { result } = renderHook(() => useChatHolder());
    expect(() => {
      result.current.store = {};
    }).toThrow(TypeError);
  });

  it("with a provider, useChatHolder gives that holder", () => {
    const holder = createChatHolder("u2");
    const wrapper = ({ children }: { children: ReactNode }) => createElement(ChatHolderContext.Provider, { value: holder }, children);
    const { result } = renderHook(() => useChatHolder(), { wrapper });
    expect(result.current).toBe(holder);
  });
});
