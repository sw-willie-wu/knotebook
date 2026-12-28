import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { matchPath, useLocation, useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { chatKeys } from "@/api/ai-chat-status";
import { ApiFail } from "@/api/client";
import { useChatHolder } from "@/lib/chat-holder";
import { CHAT_ROUTE } from "@/lib/chat-path";
import { toast } from "@/components/ui/toast";
import { rereadStatusAfterDelete, useDeleteConversationMutation } from "./chat-api";
import { getChatStore } from "./store";

export function openConversationId(pathname: string): string | null {
  return matchPath({ path: CHAT_ROUTE, end: true }, pathname)?.params.id ?? null;
}

export function useOpenConversationId(): string | null {
  return openConversationId(useLocation().pathname);
}

export function chatErrorText(t: (key: string, options?: Record<string, unknown>) => string, err: unknown): string {
  return err instanceof ApiFail ? t(`errors.${err.code}`, { defaultValue: t("errors.fallback") }) : t("errors.fallback");
}

/**
 * Must be rendered for a signed-in holder (the store throws otherwise). `deleteConversation` never rejects: it resolves true once the
 * conversation is gone (a 404 counts as gone) and false after a failure, which it has already shown as a toast.
 */
export function useDeleteConversation(): { deleteConversation: (id: string) => Promise<boolean>; isPending: boolean } {
  const { t } = useTranslation();
  const holder = useChatHolder();
  const queryClient = useQueryClient();
  const store = getChatStore(holder, queryClient);
  const userId = holder.userId ?? "";
  const mutation = useDeleteConversationMutation(userId);
  const navigate = useNavigate();
  const { pathname } = useLocation();
  // Read when the answer arrives, not when the delete was asked: the person may have opened another conversation meanwhile.
  const pathnameRef = useRef(pathname);
  useEffect(() => {
    pathnameRef.current = pathname;
  }, [pathname]);
  // `isPending` reaches the button a render later, so a quick second click would send a second DELETE.
  const busyRef = useRef(false);
  const [busy, setBusy] = useState(false);

  async function deleteConversation(id: string): Promise<boolean> {
    if (busyRef.current) return false;
    busyRef.current = true;
    setBusy(true);
    try {
      let gone404 = false;
      try {
        await mutation.mutateAsync(id);
      } catch (err) {
        if (!(err instanceof ApiFail && err.status === 404)) {
          toast({ title: chatErrorText(t, err), variant: "destructive" });
          return false;
        }
        gone404 = true;
      }
      store.forgetConversation(id);
      if (openConversationId(pathnameRef.current) === id) void navigate("/", { replace: true });
      rereadStatusAfterDelete(queryClient, userId);
      if (gone404) {
        queryClient.removeQueries({ queryKey: chatKeys.conversation(userId, id) });
        queryClient.removeQueries({ queryKey: chatKeys.references(userId, id) });
        await queryClient.invalidateQueries({ queryKey: chatKeys.conversations(userId) });
      }
      return true;
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  }

  return { deleteConversation, isPending: mutation.isPending || busy };
}
