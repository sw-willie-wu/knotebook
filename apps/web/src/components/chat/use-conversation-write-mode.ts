import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { ChatWriteMode } from "@knotebook/shared";
import { toast } from "@/components/ui/toast";
import { useChatHolder } from "@/lib/chat-holder";
import { useConversationQuery } from "./chat-api";
import { shownWriteMode } from "./store";
import { useChatStore } from "./use-chat-store";

export interface ConversationWriteMode {
  /** What the screen shows: a change being saved, else the loaded conversation. Undefined until it loads. */
  mode: ChatWriteMode | undefined;
  set: (mode: ChatWriteMode) => void;
}

export function useConversationWriteMode(conversationId: string): ConversationWriteMode {
  const { t } = useTranslation();
  const { store, snapshot } = useChatStore();
  // The conversation view loads it; the question box only follows what is there.
  const content = useConversationQuery(useChatHolder().userId ?? "", conversationId, { enabled: false });
  const shownRef = useRef<string | null>(null);
  useEffect(() => {
    shownRef.current = conversationId;
    return () => {
      shownRef.current = null;
    };
  }, [conversationId]);

  const set = useCallback(
    (mode: ChatWriteMode) => {
      store.setWriteMode(conversationId, mode).catch(() => {
        // Nothing is said while a later change is waiting, nor once another conversation is open.
        if (conversationId in store.getSnapshot().writeMode || shownRef.current !== conversationId) return;
        toast({ title: t("chat.write.failed"), variant: "destructive" });
      });
    },
    [store, conversationId, t],
  );

  return { mode: shownWriteMode(snapshot, conversationId, content.data), set };
}
