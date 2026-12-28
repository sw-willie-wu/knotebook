import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import { PHONE_QUERY, isPhone } from "@/lib/layout-tiers";

// Part of the note page chunk: importing anything from components/chat/ here would pull the chat strings into it.
// Without a provider it returns a no-op default (`enabled: false`), so every entry point renders only when `enabled`.

export type ChatPanelMode = "panel" | "sheet";

export interface ChatPanelContextValue {
  /** Whether the note offers chat: the button and the menu entry. */
  enabled: boolean;
  /** An open panel or sheet stays while this holds, also when `enabled` no longer does. */
  canStay: boolean;
  noteId: string | null;
  noteTitle: string;
  mode: ChatPanelMode | null;
  panelOpen: boolean;
  /** The conversation shown in the panel; null shows the note's list. Always null for the sheet. */
  conversationId: string | null;
  open(conversationId?: string): void;
  close(): void;
  select(conversationId: string): void;
  showList(): void;
}

const noop = () => {};
export const NOOP_CHAT_PANEL: ChatPanelContextValue = {
  enabled: false,
  canStay: false,
  noteId: null,
  noteTitle: "",
  mode: null,
  panelOpen: false,
  conversationId: null,
  open: noop,
  close: noop,
  select: noop,
  showList: noop,
};

const ChatPanelContext = createContext<ChatPanelContextValue>(NOOP_CHAT_PANEL);

export function useChatPanel(): ChatPanelContextValue {
  return useContext(ChatPanelContext);
}

export function ChatPanelProvider({ value, children }: { value: ChatPanelContextValue; children: ReactNode }) {
  return <ChatPanelContext.Provider value={value}>{children}</ChatPanelContext.Provider>;
}

export function useChatPanelController({
  noteId,
  noteTitle,
  enabled,
  canStay = enabled,
  userId,
  onOpen,
}: {
  noteId: string | null;
  noteTitle: string;
  enabled: boolean;
  canStay?: boolean;
  userId?: string | null;
  /** Called before opening; NotePage closes the other right-hand panels here so only one is open. */
  onOpen?: () => void;
}): ChatPanelContextValue {
  const onOpenRef = useRef(onOpen);
  useEffect(() => {
    onOpenRef.current = onOpen;
  });
  const [mode, setMode] = useState<ChatPanelMode | null>(null);
  // Kept while the panel is closed, so closing and reopening on the same note returns to the same conversation.
  const [conversationId, setConversationId] = useState<string | null>(null);
  const [forNote, setForNote] = useState(noteId);

  // Compared with the last non-null note: NotePage passes through `noteId === null` between two notes, and an open panel
  // must still be on its conversation when the next note arrives. A closed panel starts the next note at its list.
  if (noteId === null && mode === "sheet") setMode(null);
  if (noteId !== null && forNote !== noteId) {
    setForNote(noteId);
    if (mode === "sheet") setMode(null);
    if (mode !== "panel") setConversationId(null);
  }

  // A kept conversation belongs to the account that opened it; an open panel follows the account switch and reads under the new key.
  const [forUser, setForUser] = useState(userId);
  if (forUser !== userId) {
    setForUser(userId);
    if (mode !== "panel") setConversationId(null);
  }

  const active = canStay && noteId !== null;

  // `noteId === null` is NotePage's note-change transition, not a loss of access: keep the panel for the next note.
  useEffect(() => {
    if (active || noteId === null) return;
    setMode(null);
    setConversationId(null);
  }, [active, noteId]);

  useEffect(() => {
    if (mode === null) return;
    const mql = window.matchMedia(PHONE_QUERY);
    const onChange = () => setMode(null);
    mql.addEventListener("change", onChange);
    return () => mql.removeEventListener("change", onChange);
  }, [mode]);

  const open = useCallback(
    (id?: string) => {
      if (!active) return;
      onOpenRef.current?.();
      if (isPhone()) {
        setMode("sheet");
        setConversationId(null);
        return;
      }
      setMode("panel");
      if (id !== undefined) setConversationId(id);
    },
    [active],
  );
  const close = useCallback(() => setMode(null), []);
  const select = useCallback(
    (id: string) => {
      if (mode === "panel") setConversationId(id);
    },
    [mode],
  );
  const showList = useCallback(() => {
    if (mode === "panel") setConversationId(null);
  }, [mode]);

  const panelOpen = active && mode === "panel";
  return useMemo<ChatPanelContextValue>(
    () => ({
      enabled: enabled && noteId !== null,
      canStay: active,
      noteId,
      noteTitle,
      mode: active ? mode : null,
      panelOpen,
      conversationId: panelOpen ? conversationId : null,
      open,
      close,
      select,
      showList,
    }),
    [enabled, active, noteId, noteTitle, mode, panelOpen, conversationId, open, close, select, showList],
  );
}
