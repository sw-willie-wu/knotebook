import { useCallback, useEffect, useRef } from "react";
import { useTranslation } from "react-i18next";
import { toast } from "@/components/ui/toast";
import { useChatHolder } from "@/lib/chat-holder";
import { useConversationQuery, useConversationReferencesQuery } from "./chat-api";
import { useChatStore } from "./use-chat-store";

export interface ConversationScope {
  /** What the screen shows: a change being saved, else the loaded conversation. Undefined until it loads. */
  referencesOnly: boolean | undefined;
  set: (referencesOnly: boolean) => void;
  /** Limited to its references, and none of them is a note or file the person can open; links are never read. */
  nothingToRead: boolean;
}

export function useConversationScope(conversationId: string, options: { enabled?: boolean } = {}): ConversationScope {
  const { t } = useTranslation();
  const { store, snapshot } = useChatStore();
  const userId = useChatHolder().userId ?? "";
  const content = useConversationQuery(userId, conversationId, options);
  const references = useConversationReferencesQuery(userId, conversationId, options);
  const shownRef = useRef<string | null>(null);
  useEffect(() => {
    shownRef.current = conversationId;
    return () => {
      shownRef.current = null;
    };
  }, [conversationId]);

  const set = useCallback(
    (referencesOnly: boolean) => {
      // Nothing is said while a later change is waiting, nor once another conversation is open, which "this conversation" would mean.
      const silent = () => conversationId in store.getSnapshot().referencesOnly || shownRef.current !== conversationId;
      store.setReferencesOnly(conversationId, referencesOnly).then(
        () => {
          if (!silent()) toast({ title: t(referencesOnly ? "chat.scope.nowReferences" : "chat.scope.nowAll") });
        },
        () => {
          if (!silent()) toast({ title: t("chat.scope.failed"), variant: "destructive" });
        },
      );
    },
    [store, conversationId, t],
  );

  const referencesOnly = snapshot.referencesOnly[conversationId] ?? content.data?.referencesOnly;
  const nothingToRead = referencesOnly === true && references.data !== undefined && !references.data.some((r) => r.accessible && r.kind !== "link");
  return { referencesOnly, set, nothingToRead };
}
