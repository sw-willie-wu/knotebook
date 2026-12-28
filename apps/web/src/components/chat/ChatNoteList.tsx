import { useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import type { ChatConversationSummaryDto, ChatStatusDto } from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import { ApiFail } from "@/api/client";
import { useChatHolder } from "@/lib/chat-holder";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { Plus } from "@/components/ui/icons";
import { relativeTime } from "@/components/comments/comment-format";
import { useCreateNoteConversationMutation, useNoteConversationsQuery } from "./chat-api";
import { singleLineTitle } from "./relative-title";
import { StartChatButton } from "./StartChatButton";
import { chatErrorText } from "./use-delete-conversation";
import { useShowsUnread } from "./use-mark-read";
import { useRunningConversationIds } from "./use-running-conversation";

const MESSAGE_CLASS = "px-2 py-2 text-sm text-muted-foreground";

function NoteConversationRow({
  conversation,
  running,
  onPick,
}: {
  conversation: ChatConversationSummaryDto;
  running: boolean;
  onPick: (id: string) => void;
}) {
  const { t, i18n } = useTranslation();
  const title = singleLineTitle(conversation.title, t("chat.sidebar.untitled"));
  const unread = useShowsUnread(conversation.id, conversation.unread);
  return (
    <li data-node-kind="conversation" data-node-id={conversation.id}>
      <button
        type="button"
        title={title}
        onClick={() => onPick(conversation.id)}
        className="block w-full min-w-0 rounded-md px-2 py-1.5 text-left text-[13px] hover:bg-brand-soft hover:text-brand-on-soft focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <div className={cn("truncate", unread && "font-semibold")} dir="auto">{title}</div>
        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] font-normal text-muted-foreground">
          {running && <span data-chat-running="" aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-brand motion-safe:animate-pulse" />}
          {unread && !running && <span data-chat-unread="" aria-hidden="true" className="size-2 shrink-0 rounded-full bg-brand" />}
          <span className="truncate">{relativeTime(conversation.updatedAt, i18n.language)}</span>
          {running && <span className="sr-only">{t("chat.sidebar.answering")}</span>}
          {unread && <span className="sr-only">{t("chat.sidebar.unread")}</span>}
        </div>
      </button>
    </li>
  );
}

/** Must be rendered for a signed-in holder. A row opens the conversation through `onPick`; the list never navigates. */
export function ChatNoteList({
  noteId,
  status,
  onPick,
  onCreated,
}: {
  noteId: string;
  status: ChatStatusDto;
  onPick: (id: string) => void;
  onCreated: (id: string) => void;
}) {
  const { t } = useTranslation();
  const holder = useChatHolder();
  const userId = holder.userId ?? "";
  const queryClient = useQueryClient();
  const list = useNoteConversationsQuery(userId, noteId, { enabled: holder.userId !== null });
  const create = useCreateNoteConversationMutation(userId, noteId);
  const runningIds = useRunningConversationIds();
  // `isPending` reaches the button a render later, so a quick second click would send a second POST.
  const busyRef = useRef(false);
  // An answer for a list that went away (closed, another note or person) must not navigate or open anything; the conversation stays in that note's list.
  const listKey = `${userId}\n${noteId}`;
  const liveKeyRef = useRef<string | null>(null);
  useEffect(() => {
    liveKeyRef.current = listKey;
    return () => {
      liveKeyRef.current = null;
    };
  }, [listKey]);
  const [createError, setCreateError] = useState<string | null>(null);

  async function startConversation(): Promise<void> {
    if (busyRef.current) return;
    busyRef.current = true;
    setCreateError(null);
    const askedFor = listKey;
    try {
      const { id } = await create.mutateAsync();
      if (liveKeyRef.current === askedFor) onCreated(id);
    } catch (err) {
      // Chat turned off since the status was read answers 404 too: the refetched status closes the panel or sheet.
      if (err instanceof ApiFail && err.status === 404) void queryClient.invalidateQueries({ queryKey: chatKeys.status(userId) });
      if (liveKeyRef.current === askedFor) setCreateError(chatErrorText(t, err));
    } finally {
      busyRef.current = false;
    }
  }

  function renderBody(): ReactNode {
    if (list.isPending) return <p className={MESSAGE_CLASS}>{t("app.loading")}</p>;
    // A failed background refetch keeps the list it already has. A 404 means the note just went away or became unreadable.
    if (list.data === undefined) {
      return (
        <div role="alert" className="flex flex-col items-start gap-3 px-2 py-2">
          <p className="text-sm text-destructive">{t("errors.fallback")}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => void list.refetch()}>
            {t("app.retry")}
          </Button>
        </div>
      );
    }
    if (list.data.length === 0) return <p className={MESSAGE_CLASS}>{t(status.available ? "chat.panel.empty" : "chat.unavailable.title")}</p>;
    return (
      <ul className="space-y-0.5">
        {list.data.map((conversation) => (
          <NoteConversationRow key={conversation.id} conversation={conversation} running={runningIds.includes(conversation.id)} onPick={onPick} />
        ))}
      </ul>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="shrink-0 px-3 pt-2 pb-1">
        <StartChatButton
          status={status}
          label={t("chat.sidebar.newChat")}
          pending={create.isPending}
          onStart={() => void startConversation()}
          variant="outline"
          size="sm"
          onKeyDown={(event) => {
            if (event.key === "Enter" && event.repeat) event.preventDefault();
          }}
        >
          <Plus aria-hidden="true" className="h-3.5 w-3.5" />
          {t("chat.sidebar.newChat")}
        </StartChatButton>
        {createError !== null && (
          <p role="alert" className="mt-2 text-sm text-destructive">
            {createError}
          </p>
        )}
      </div>
      <div className="min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-1 pb-2">{renderBody()}</div>
    </div>
  );
}
