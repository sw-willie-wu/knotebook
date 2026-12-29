import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import type { ChatStatusDto } from "@knotebook/shared";
import { useNavigate } from "react-router";
import { useChatStatus } from "@/api/ai-chat-status";
import { useChatHolder } from "@/lib/chat-holder";
import { FROSTED_SURFACE } from "@/components/ui/frosted";
import { PenLine, Plus } from "@/components/ui/icons";
import { toast } from "@/components/ui/toast";
import { StartChatButton } from "./StartChatButton";
import { createAndOpenConversation } from "./start-conversation";

/** Same rule as the chat tab's header "+": chat is on and its list can be read. */
function useStartChatConversation(): { status: ChatStatusDto | undefined; readable: boolean; pending: boolean; start: () => void } {
  const holder = useChatHolder();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const status = useChatStatus(holder.userId, { refetchOnMount: false, retryOnMount: false });
  const [pending, setPending] = useState(false);
  // State alone lets a second press in the same tick through.
  const busy = useRef(false);
  const readable = holder.userId !== null && status.data?.enabled === true && status.data.reason !== "reading_unavailable";

  function start(): void {
    if (busy.current) return;
    busy.current = true;
    setPending(true);
    void createAndOpenConversation({ holder, queryClient, navigate }).then((result) => {
      busy.current = false;
      setPending(false);
      // A joined start is reported by the caller that began it; a 404 means chat was turned off, and the refetched status removes the tab.
      if (!result.ok && result.joined !== true && result.code !== "not_found") toast({ title: result.message, variant: "destructive" });
    });
  }

  return { status: status.data, readable, pending, start };
}

/** The sidebar footer's "New note" element; keep the classes in step with `SidebarFooter`. */
export function ChatFooterButton() {
  const { t } = useTranslation();
  const { status, readable, pending, start } = useStartChatConversation();
  if (!readable) return null;
  return (
    <div className="m-2">
      <StartChatButton status={status} label={t("sidebar.newConversation")} pending={pending} onStart={start} variant="brand" className="w-full">
        <Plus aria-hidden="true" className="h-4 w-4" />
        {t("sidebar.newConversation")}
      </StartChatButton>
    </div>
  );
}

/** Same button as the new-note FAB in `PhoneListFabs`; keep the classes in step. */
export function ChatNewConversationFab() {
  const { t } = useTranslation();
  const { status, readable, pending, start } = useStartChatConversation();
  if (!readable) return null;
  return (
    <StartChatButton
      status={status}
      label={t("sidebar.newConversation")}
      iconOnly
      pending={pending}
      onStart={start}
      variant="ghost"
      size="icon"
      data-phone-fab="new-conversation"
      className={`fixed bottom-[calc(1rem+env(safe-area-inset-bottom))] right-[calc(1rem+env(safe-area-inset-right))] z-10 h-14 w-14 rounded-full text-brand-on-soft hover:text-brand-on-soft ${FROSTED_SURFACE}`}
    >
      <PenLine aria-hidden="true" className="h-[22px] w-[22px]" />
    </StartChatButton>
  );
}
