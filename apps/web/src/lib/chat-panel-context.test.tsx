import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { act, renderHook } from "@testing-library/react";
import type { ReactNode } from "react";
import { stubLayoutTier } from "@/test/layout-tier";
import { ChatPanelProvider, NOOP_CHAT_PANEL, useChatPanel, useChatPanelController, type ChatPanelContextValue } from "./chat-panel-context";

const NOTE_A = "0b9c6f1e-5d1a-4c8e-9a3b-2f4d6e8a1c01";
const NOTE_B = "0b9c6f1e-5d1a-4c8e-9a3b-2f4d6e8a1c02";
const CONV_X = "7d2e4a6c-1b3f-4e5d-8c9a-0f1e2d3c4b01";
const CONV_Y = "7d2e4a6c-1b3f-4e5d-8c9a-0f1e2d3c4b02";
const USER_ALICE = "3a5c7e9b-2d4f-4a6c-8e0b-1c3d5e7f9a01";
const USER_BOB = "3a5c7e9b-2d4f-4a6c-8e0b-1c3d5e7f9a02";

interface Props {
  noteId: string | null;
  enabled: boolean;
  canStay?: boolean;
  userId?: string | null;
}

function setup(opts: { enabled?: boolean; onOpen?: () => void } = {}) {
  return renderHook<ChatPanelContextValue, Props>((props) => useChatPanelController({ ...props, noteTitle: "Alice's plan", onOpen: opts.onOpen }), {
    initialProps: { noteId: NOTE_A, enabled: opts.enabled ?? true },
  });
}

describe("chat panel context", () => {
  let tier: ReturnType<typeof stubLayoutTier>;
  beforeEach(() => {
    tier = stubLayoutTier("docked");
  });
  afterEach(() => vi.unstubAllGlobals());

  it("without a provider: the no-op default, nothing throws", () => {
    const { result } = renderHook(() => useChatPanel());
    expect(result.current).toBe(NOOP_CHAT_PANEL);
    expect(() => result.current.open()).not.toThrow();
  });

  it("the provider hands its value to useChatPanel", () => {
    const value: ChatPanelContextValue = { ...NOOP_CHAT_PANEL, enabled: true, noteId: NOTE_A };
    const wrapper = ({ children }: { children: ReactNode }) => <ChatPanelProvider value={value}>{children}</ChatPanelProvider>;
    const { result } = renderHook(() => useChatPanel(), { wrapper });
    expect(result.current).toBe(value);
  });

  it("starts closed on the note's list and passes the note through", () => {
    const { result } = setup();
    expect(result.current).toMatchObject({ enabled: true, noteId: NOTE_A, noteTitle: "Alice's plan", mode: null, panelOpen: false, conversationId: null });
  });

  it("open() runs onOpen once, then opens the panel on the list", () => {
    const onOpen = vi.fn();
    const { result } = setup({ onOpen });
    act(() => result.current.open());
    expect(onOpen).toHaveBeenCalledTimes(1);
    expect(result.current).toMatchObject({ mode: "panel", panelOpen: true, conversationId: null });
  });

  it("open() while disabled neither opens nor runs onOpen", () => {
    const onOpen = vi.fn();
    const { result } = setup({ enabled: false, onOpen });
    act(() => result.current.open(CONV_X));
    expect(onOpen).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({ enabled: false, mode: null, panelOpen: false, conversationId: null });
  });

  it("no longer offered but allowed to stay: an open panel keeps its conversation, also on the next note, until it is closed", () => {
    const { result, rerender } = setup();
    act(() => result.current.open(CONV_X));
    rerender({ noteId: NOTE_A, enabled: false, canStay: true });
    expect(result.current).toMatchObject({ enabled: false, canStay: true, mode: "panel", panelOpen: true, conversationId: CONV_X });
    rerender({ noteId: NOTE_B, enabled: false, canStay: true });
    expect(result.current).toMatchObject({ panelOpen: true, conversationId: CONV_X });
    act(() => result.current.close());
    expect(result.current).toMatchObject({ mode: null, panelOpen: false });
    act(() => result.current.open(CONV_X));
    rerender({ noteId: NOTE_B, enabled: false, canStay: false });
    expect(result.current).toMatchObject({ mode: null, panelOpen: false });
  });

  it("open() during the null note transition does nothing", () => {
    const onOpen = vi.fn();
    const { result, rerender } = setup({ onOpen });
    rerender({ noteId: null, enabled: true });
    act(() => result.current.open());
    expect(onOpen).not.toHaveBeenCalled();
    expect(result.current).toMatchObject({ enabled: false, mode: null });
  });

  it("open(id) on a desktop width opens the panel on that conversation", () => {
    const { result } = setup();
    act(() => result.current.open(CONV_X));
    expect(result.current).toMatchObject({ mode: "panel", panelOpen: true, conversationId: CONV_X });
    act(() => result.current.open(CONV_Y));
    expect(result.current.conversationId).toBe(CONV_Y);
  });

  it("below 640 open() opens the full-page sheet, which never shows a conversation", () => {
    tier.setLayoutTier("phone");
    const { result } = setup();
    act(() => result.current.open(CONV_X));
    expect(result.current).toMatchObject({ mode: "sheet", panelOpen: false, conversationId: null });
  });

  it("close() keeps the conversation: open() on the same note returns to it", () => {
    const { result } = setup();
    act(() => result.current.open(CONV_X));
    act(() => result.current.close());
    expect(result.current).toMatchObject({ mode: null, panelOpen: false, conversationId: null });
    act(() => result.current.open());
    expect(result.current).toMatchObject({ panelOpen: true, conversationId: CONV_X });
  });

  it("select() shows a conversation and showList() returns to the list", () => {
    const { result } = setup();
    act(() => result.current.open());
    act(() => result.current.select(CONV_X));
    expect(result.current.conversationId).toBe(CONV_X);
    act(() => result.current.showList());
    expect(result.current).toMatchObject({ panelOpen: true, conversationId: null });
  });

  it("after Back to list, closing and reopening shows the list", () => {
    const { result } = setup();
    act(() => result.current.open(CONV_X));
    act(() => result.current.showList());
    act(() => result.current.close());
    act(() => result.current.open());
    expect(result.current).toMatchObject({ panelOpen: true, conversationId: null });
  });

  it("a note change keeps an open panel on the same conversation", () => {
    const { result, rerender } = setup();
    act(() => result.current.open(CONV_X));
    rerender({ noteId: NOTE_B, enabled: true });
    expect(result.current).toMatchObject({ noteId: NOTE_B, panelOpen: true, conversationId: CONV_X });
  });

  it("passing through a null note on the way to the next one keeps the panel and its conversation", () => {
    const { result, rerender } = setup();
    act(() => result.current.open(CONV_X));
    rerender({ noteId: null, enabled: true });
    expect(result.current).toMatchObject({ enabled: false, panelOpen: false, conversationId: null });
    rerender({ noteId: NOTE_B, enabled: true });
    expect(result.current).toMatchObject({ noteId: NOTE_B, panelOpen: true, conversationId: CONV_X });
  });

  it("a note change while the panel is closed starts the next note at its list", () => {
    const { result, rerender } = setup();
    act(() => result.current.open(CONV_X));
    act(() => result.current.close());
    rerender({ noteId: null, enabled: true });
    rerender({ noteId: NOTE_B, enabled: true });
    act(() => result.current.open());
    expect(result.current).toMatchObject({ noteId: NOTE_B, panelOpen: true, conversationId: null });
  });

  it("leaving a note and coming back to the same one is not a note change: a closed panel still returns to its conversation", () => {
    const { result, rerender } = setup();
    act(() => result.current.open(CONV_X));
    act(() => result.current.close());
    rerender({ noteId: null, enabled: true });
    rerender({ noteId: NOTE_A, enabled: true });
    act(() => result.current.open());
    expect(result.current).toMatchObject({ noteId: NOTE_A, panelOpen: true, conversationId: CONV_X });
  });

  it("a note change closes the sheet", () => {
    tier.setLayoutTier("phone");
    const { result, rerender } = setup();
    act(() => result.current.open());
    expect(result.current.mode).toBe("sheet");
    rerender({ noteId: null, enabled: true });
    rerender({ noteId: NOTE_B, enabled: true });
    expect(result.current.mode).toBeNull();
  });

  it("a direct note change closes the sheet", () => {
    tier.setLayoutTier("phone");
    const { result, rerender } = setup();
    act(() => result.current.open());
    rerender({ noteId: NOTE_B, enabled: true });
    expect(result.current.mode).toBeNull();
  });

  it("opening the sheet drops the kept conversation", () => {
    const { result } = setup();
    act(() => result.current.open(CONV_X));
    act(() => result.current.close());
    act(() => tier.setLayoutTier("phone"));
    act(() => result.current.open());
    act(() => result.current.close());
    act(() => tier.setLayoutTier("docked"));
    act(() => result.current.open());
    expect(result.current).toMatchObject({ panelOpen: true, conversationId: null });
  });

  it("an account switch while the panel is closed drops the kept conversation", () => {
    const { result, rerender } = setup();
    rerender({ noteId: NOTE_A, enabled: true, userId: USER_ALICE });
    act(() => result.current.open(CONV_X));
    act(() => result.current.close());
    rerender({ noteId: NOTE_A, enabled: true, userId: USER_BOB });
    act(() => result.current.open());
    expect(result.current).toMatchObject({ panelOpen: true, conversationId: null });
  });

  it("an account switch leaves an open panel on its conversation", () => {
    const { result, rerender } = setup();
    rerender({ noteId: NOTE_A, enabled: true, userId: USER_ALICE });
    act(() => result.current.open(CONV_X));
    rerender({ noteId: NOTE_A, enabled: true, userId: USER_BOB });
    expect(result.current).toMatchObject({ panelOpen: true, conversationId: CONV_X });
  });

  it("losing the chat (disabled on the same note) closes the panel and forgets the conversation", () => {
    const { result, rerender } = setup();
    act(() => result.current.open(CONV_X));
    rerender({ noteId: NOTE_A, enabled: false });
    expect(result.current).toMatchObject({ enabled: false, mode: null, panelOpen: false, conversationId: null });
    rerender({ noteId: NOTE_A, enabled: true });
    expect(result.current).toMatchObject({ mode: null, panelOpen: false });
    act(() => result.current.open());
    expect(result.current).toMatchObject({ panelOpen: true, conversationId: null });
  });

  it("select() and showList() change nothing while the panel is closed", () => {
    const { result } = setup();
    act(() => result.current.open(CONV_X));
    act(() => result.current.close());
    act(() => result.current.select(CONV_Y));
    act(() => result.current.open());
    expect(result.current.conversationId).toBe(CONV_X);
    act(() => result.current.close());
    act(() => result.current.showList());
    act(() => result.current.open());
    expect(result.current.conversationId).toBe(CONV_X);
  });

  it("select() changes nothing in the sheet", () => {
    tier.setLayoutTier("phone");
    const { result } = setup();
    act(() => result.current.open());
    act(() => result.current.select(CONV_X));
    expect(result.current).toMatchObject({ mode: "sheet", conversationId: null });
    act(() => tier.setLayoutTier("docked"));
    act(() => result.current.open());
    expect(result.current).toMatchObject({ panelOpen: true, conversationId: null });
  });

  it("crossing into the phone width closes the panel", () => {
    const { result } = setup();
    act(() => result.current.open(CONV_X));
    act(() => tier.setLayoutTier("phone"));
    expect(result.current).toMatchObject({ mode: null, panelOpen: false });
  });

  it("crossing out of the phone width closes the sheet", () => {
    tier.setLayoutTier("phone");
    const { result } = setup();
    act(() => result.current.open());
    act(() => tier.setLayoutTier("compact"));
    expect(result.current.mode).toBeNull();
  });
});
