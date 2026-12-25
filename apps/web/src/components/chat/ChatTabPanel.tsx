import { useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import type { ChatConversationSummaryDto, ChatStatusDto } from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import { ApiFail } from "@/api/client";
import { useChatHolder } from "@/lib/chat-holder";
import { chatPath } from "@/lib/chat-path";
import { cn } from "@/lib/utils";
import { Button } from "@/components/ui/button";
import { ROW_ICON_HIT, ROW_ICON_ROW } from "@/components/ui/hit-area";
import { Plus, Trash } from "@/components/ui/icons";
import { hoverReveal } from "@/components/ui/reveal";
import { RowIconButton } from "@/components/ui/row-icon-button";
import { toast } from "@/components/ui/toast";
import { relativeTime } from "@/components/comments/comment-format";
import { tabSpec, type HeaderActionId } from "@/components/sidebar/tab-specs";
import { PHONE_LIST_HEADER_STICKY, PHONE_LIST_SCROLLER } from "@/components/sidebar/phone-bar";
import { usePhoneListScroll } from "@/components/sidebar/phone-list-scroll";
import { useConversationsQuery, useCreateConversationMutation } from "./chat-api";
import { DeleteConversationDialog } from "./DeleteConversationDialog";
import { singleLineTitle } from "./relative-title";
import { getChatStore } from "./store";
import { chatErrorText, useDeleteConversation, useOpenConversationId } from "./use-delete-conversation";

const MESSAGE_CLASS = "p-2 text-sm text-muted-foreground";

/** Only the id, so the list doesn't re-render on every streamed piece of an answer. */
function useRunningConversationId(): string | null {
  const store = getChatStore(useChatHolder(), useQueryClient());
  const read = () => store.getSnapshot().running?.conversationId ?? null;
  return useSyncExternalStore(store.subscribe, read, read);
}

function ConversationRow({
  conversation,
  open,
  running,
  onDelete,
}: {
  conversation: ChatConversationSummaryDto;
  open: boolean;
  running: boolean;
  onDelete: (id: string, trigger: HTMLElement) => void;
}) {
  const { t, i18n } = useTranslation();
  const title = singleLineTitle(conversation.title, t("chat.sidebar.untitled"));
  return (
    <li
      data-node-kind="conversation"
      data-node-id={conversation.id}
      className={cn(
        "group/noterow flex items-center gap-0.5 rounded-md py-1.5 pl-2 pr-0.75 text-[13px]",
        open ? "bg-brand-soft font-medium text-brand-on-soft" : "hover:bg-brand-soft hover:text-brand-on-soft",
        ROW_ICON_ROW,
      )}
    >
      <Link
        to={chatPath(conversation.id)}
        aria-current={open ? "page" : undefined}
        title={title}
        className="min-w-0 flex-1 rounded-sm focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring"
      >
        <div className="truncate" dir="auto">{title}</div>
        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] font-normal text-muted-foreground">
          {running && <span data-chat-running="" aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-brand motion-safe:animate-pulse" />}
          <span className="truncate">{relativeTime(conversation.updatedAt, i18n.language)}</span>
          {running && <span className="sr-only">{t("chat.sidebar.answering")}</span>}
        </div>
      </Link>
      <RowIconButton
        label={t("chat.sidebar.deleteFor", { title })}
        tone="destructive"
        icon={<Trash aria-hidden="true" className="h-3.5 w-3.5" />}
        onClick={(event) => onDelete(conversation.id, event.currentTarget)}
        className={cn("h-6 w-6", ROW_ICON_HIT, hoverReveal("noterow"))}
      />
    </li>
  );
}

/** Rendered only for a signed-in holder while chat is on; the shell passes the status it already holds. */
export function ChatTabPanel({ status }: { status: ChatStatusDto }) {
  const { t } = useTranslation();
  const holder = useChatHolder();
  const userId = holder.userId ?? "";
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  // Without the note editing service the server has no other chat route, so the list would only answer 404.
  const readable = status.reason !== "reading_unavailable";
  const list = useConversationsQuery(userId, { enabled: readable });
  const create = useCreateConversationMutation(userId);
  const { deleteConversation, isPending: deletePending } = useDeleteConversation();
  const openId = useOpenConversationId();
  const runningId = useRunningConversationId();
  const headerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  usePhoneListScroll(listRef, headerRef);
  const createBusyRef = useRef(false);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  // A ref: the state is already cleared in the render that closes the dialog.
  const openerRef = useRef<HTMLElement | null>(null);
  const submittedRef = useRef(false);

  async function startConversation(): Promise<void> {
    if (createBusyRef.current) return;
    createBusyRef.current = true;
    try {
      const { id } = await create.mutateAsync();
      void navigate(chatPath(id));
    } catch (err) {
      // Chat was turned off since the status was read: the refetched status takes the tab away.
      if (err instanceof ApiFail && err.status === 404) void queryClient.invalidateQueries({ queryKey: chatKeys.status(userId) });
      else toast({ title: chatErrorText(t, err), variant: "destructive" });
    } finally {
      createBusyRef.current = false;
    }
  }

  function renderAction(action: HeaderActionId): ReactNode {
    if (action !== "newChat" || !readable || !status.enabled) return null;
    const label = t("chat.sidebar.newChat");
    return (
      <Button
        key={action}
        type="button"
        variant="ghost"
        size="icon"
        aria-label={label}
        title={label}
        disabled={create.isPending}
        onClick={() => void startConversation()}
        onKeyDown={(event) => {
          if (event.key === "Enter" && event.repeat) event.preventDefault();
        }}
        className={cn("h-6 w-6 shrink-0", ROW_ICON_HIT)}
      >
        <Plus aria-hidden="true" className="h-3.5 w-3.5" />
      </Button>
    );
  }

  function renderBody(): ReactNode {
    if (!readable) return <p className={MESSAGE_CLASS}>{t("chat.reason.reading_unavailable")}</p>;
    if (list.isPending) return <p className={MESSAGE_CLASS}>{t("app.loading")}</p>;
    // A failed background refetch keeps the list it already has.
    if (list.data === undefined) {
      return (
        <div role="alert" className="flex flex-col items-start gap-3 p-2">
          <p className="text-sm text-destructive">{chatErrorText(t, list.error)}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => void list.refetch()}>
            {t("app.retry")}
          </Button>
        </div>
      );
    }
    if (list.data.length === 0) return <p className={MESSAGE_CLASS}>{t("chat.sidebar.empty")}</p>;
    return (
      <ul className="space-y-0.5">
        {list.data.map((conversation) => (
          <ConversationRow
            key={conversation.id}
            conversation={conversation}
            open={conversation.id === openId}
            running={conversation.id === runningId}
            onDelete={(id, trigger) => {
              openerRef.current = trigger;
              submittedRef.current = false;
              setDeleteId(id);
            }}
          />
        ))}
      </ul>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div ref={headerRef} data-sidebar-header="" className={cn("flex items-center gap-0.5 pl-2 pr-2.75 pt-3 pb-1 pointer-coarse:pb-2.5", ROW_ICON_ROW, PHONE_LIST_HEADER_STICKY)}>
        <span className="flex h-6 min-w-0 flex-1 items-center px-2 text-[11px] font-semibold tracking-wide text-muted-foreground">
          <span className="truncate">{t(tabSpec("chat").labelKey)}</span>
        </span>
        {tabSpec("chat").actions.map(renderAction)}
      </div>
      <div data-sidebar-list="" tabIndex={-1} ref={listRef} className={cn("min-h-0 flex-1 overflow-y-auto overscroll-y-contain px-2 focus-visible:outline-none", PHONE_LIST_SCROLLER)}>
        {renderBody()}
      </div>
      <DeleteConversationDialog
        open={deleteId !== null}
        pending={deletePending}
        onConfirm={() => {
          if (deleteId === null) return;
          const target = deleteId;
          submittedRef.current = true;
          void deleteConversation(target).then((gone) => {
            if (!gone) submittedRef.current = false;
            setDeleteId((current) => (current === target ? null : current));
          });
        }}
        onOpenChange={(next) => {
          if (!next) setDeleteId(null);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          const opener = openerRef.current;
          if (!submittedRef.current && opener?.isConnected) opener.focus();
          else listRef.current?.focus();
        }}
      />
    </div>
  );
}
