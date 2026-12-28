import "@/i18n/trash-strings";
import { memo, useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link, useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import type { ChatConversationSummaryDto, ChatStatusDto } from "@knotebook/shared";
import { useChatHolder } from "@/lib/chat-holder";
import { chatPath } from "@/lib/chat-path";
import { selectAllState } from "@/lib/sidebar-selection";
import { useSidebarTabActions, useSidebarTabState } from "@/lib/sidebar-tab";
import { cn } from "@/lib/utils";
import { useWidePointer } from "@/lib/wide-pointer";
import { Button } from "@/components/ui/button";
import { ROW_ICON_HIT, ROW_ICON_HIT_BORDERED, ROW_ICON_ROW } from "@/components/ui/hit-area";
import { Plus, SquareCheck, Trash, X } from "@/components/ui/icons";
import { hoverReveal } from "@/components/ui/reveal";
import { RowIconButton } from "@/components/ui/row-icon-button";
import { SelectAllCheckbox, SelectionCheckbox } from "@/components/ui/selection-checkbox";
import { toast } from "@/components/ui/toast";
import { relativeTime } from "@/components/comments/comment-format";
import { tabSpec, type HeaderActionId } from "@/components/sidebar/tab-specs";
import { PHONE_LIST_HEADER_STICKY, PHONE_LIST_SCROLLER } from "@/components/sidebar/phone-bar";
import { usePhoneListScroll } from "@/components/sidebar/phone-list-scroll";
import { useConversationsQuery } from "./chat-api";
import { ChatSelectToolbar, conversationSelectionKey, selectedConversationIds } from "./ChatSelectFooter";
import { DeleteConversationDialog } from "./DeleteConversationDialog";
import { singleLineTitle } from "./relative-title";
import { StartChatButton } from "./StartChatButton";
import { createAndOpenConversation } from "./start-conversation";
import { chatErrorText, useDeleteConversation, useOpenConversationId } from "./use-delete-conversation";
import { useShowsUnread } from "./use-mark-read";
import { useRunningConversationIds } from "./use-running-conversation";

const MESSAGE_CLASS = "p-2 text-sm text-muted-foreground";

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
  const unread = useShowsUnread(conversation.id, conversation.unread);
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
        <div className={cn("truncate", unread && "font-semibold")} dir="auto">{title}</div>
        <div className="mt-0.5 flex items-center gap-1.5 text-[11px] font-normal text-muted-foreground">
          {running && <span data-chat-running="" aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-brand motion-safe:animate-pulse" />}
          {unread && !running && <span data-chat-unread="" aria-hidden="true" className="size-2 shrink-0 rounded-full bg-brand" />}
          <span className="truncate">{relativeTime(conversation.updatedAt, i18n.language)}</span>
          {running && <span className="sr-only">{t("chat.sidebar.answering")}</span>}
          {unread && <span className="sr-only">{t("chat.sidebar.unread")}</span>}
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

/** memo: ticking a row doesn't re-render the others (`onToggle` is stable). */
const SelectableConversationRow = memo(function SelectableConversationRow({
  conversation,
  checked,
  running,
  onToggle,
}: {
  conversation: ChatConversationSummaryDto;
  checked: boolean;
  running: boolean;
  onToggle: (key: string, shiftKey: boolean) => void;
}) {
  const { t, i18n } = useTranslation();
  const title = singleLineTitle(conversation.title, t("chat.sidebar.untitled"));
  const key = conversationSelectionKey(conversation.id);
  const unread = useShowsUnread(conversation.id, conversation.unread);
  return (
    <li data-node-kind="conversation" data-node-id={conversation.id} title={title}>
      {/* select-none: Shift+click on the text must not select page text. */}
      <label
        className={cn(
          "flex cursor-pointer select-none items-start gap-2 rounded-md py-1.5 pl-2 pr-1 text-[13px]",
          checked ? "bg-brand-soft font-medium text-brand-on-soft" : "hover:bg-brand-soft hover:text-brand-on-soft",
        )}
        // Firefox doesn't forward a label's click to its checkbox while a modifier is held, so the row toggles itself then.
        onClick={(event) => {
          if (!(event.shiftKey || event.ctrlKey || event.metaKey) || event.target instanceof HTMLInputElement) return;
          event.preventDefault();
          onToggle(key, event.shiftKey);
        }}
      >
        <SelectionCheckbox checked={checked} onChange={(event) => onToggle(key, (event.nativeEvent as MouseEvent).shiftKey)} className="mt-0.5" />
        <span className="min-w-0 flex-1">
          <span className={cn("block truncate", unread && "font-semibold")} dir="auto">
            {title}
          </span>
          <span className="mt-0.5 flex items-center gap-1.5 text-[11px] font-normal text-muted-foreground">
            {running && <span data-chat-running="" aria-hidden="true" className="size-1.5 shrink-0 rounded-full bg-brand motion-safe:animate-pulse" />}
            {unread && !running && <span data-chat-unread="" aria-hidden="true" className="size-2 shrink-0 rounded-full bg-brand" />}
            <span className="truncate">{relativeTime(conversation.updatedAt, i18n.language)}</span>
            {running && <span className="sr-only">{t("chat.sidebar.answering")}</span>}
            {unread && <span className="sr-only">{t("chat.sidebar.unread")}</span>}
          </span>
        </span>
      </label>
    </li>
  );
});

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
  const { deleteConversation, isPending: deletePending } = useDeleteConversation();
  const openId = useOpenConversationId();
  const runningIds = useRunningConversationIds();
  const headerRef = useRef<HTMLDivElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  usePhoneListScroll(listRef, headerRef);
  const { selection } = useSidebarTabState();
  const { updateSelection, endSelectionIfActive } = useSidebarTabActions();
  const wide = useWidePointer();
  const selectButtonRef = useRef<HTMLButtonElement>(null);
  const doneButtonRef = useRef<HTMLButtonElement>(null);
  // Set only by the instance that acted: the static card and the drawer are both mounted, and the other must not take focus.
  const focusAfterRef = useRef<"done" | "select" | null>(null);
  const [starting, setStarting] = useState(false);
  const [deleteId, setDeleteId] = useState<string | null>(null);
  // A ref: the state is already cleared in the render that closes the dialog.
  const openerRef = useRef<HTMLElement | null>(null);
  const submittedRef = useRef(false);

  const conversations = list.data ?? [];
  const order = conversations.map((conversation) => conversationSelectionKey(conversation.id));
  const selectedCount = selectedConversationIds(conversations, selection.keys).length;

  useEffect(() => {
    const target = focusAfterRef.current;
    if (target === null) return;
    focusAfterRef.current = null;
    (target === "done" ? doneButtonRef : selectButtonRef).current?.focus();
  }, [selection.active]);

  // Crossing the wide/narrow breakpoint while selecting swaps the header and drops the focused button; hand the focus to the new form's
  // ✕ or Done when it was in this header (read at render, while the old header is still there).
  const focusInHeaderRef = useRef(false);
  focusInHeaderRef.current = headerRef.current?.contains(document.activeElement) ?? false;
  const prevWideRef = useRef(wide);
  useLayoutEffect(() => {
    if (prevWideRef.current === wide) return;
    prevWideRef.current = wide;
    const active = document.activeElement;
    if (focusInHeaderRef.current && (active === null || active === document.body)) doneButtonRef.current?.focus();
  }, [wide]);

  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    // Keys bubbling through the React tree from a portal (the wide toolbar's dialog) only close that dialog.
    if (!event.currentTarget.contains(event.target as Node)) return;
    if (event.key !== "Escape" || !selection.active) return;
    focusAfterRef.current = "select";
    // The search highlight's Esc listener yields to a prevented event.
    if (endSelectionIfActive()) event.preventDefault();
  }

  const toggleRow = useCallback(
    (key: string, shiftKey: boolean): void => {
      const keys = (list.data ?? []).map((conversation) => conversationSelectionKey(conversation.id));
      updateSelection(shiftKey ? { type: "range", key, order: keys } : { type: "toggle", key });
    },
    [list.data, updateSelection],
  );

  function startConversation(): void {
    setStarting(true);
    void createAndOpenConversation({ holder, queryClient, navigate }).then((result) => {
      setStarting(false);
      // A joined start is reported by the caller that began it. A 404 means chat was turned off since the status was read: the
      // refetched status takes the tab away.
      if (!result.ok && result.joined !== true && result.code !== "not_found") toast({ title: result.message, variant: "destructive" });
    });
  }

  function renderAction(action: HeaderActionId): ReactNode {
    if (action === "selectMode") {
      return (
        <Button
          key={action}
          ref={selectButtonRef}
          type="button"
          variant="ghost"
          size="icon"
          aria-label={t("trash.select")}
          title={t("trash.select")}
          disabled={conversations.length === 0}
          // Found by the footer's Esc and by the drawer's Esc through `SIDEBAR_SELECT_BUTTON`.
          data-sidebar-select=""
          onClick={() => {
            // `start` clears the ticks, so don't resend it.
            if (selection.active) return;
            focusAfterRef.current = "done";
            updateSelection({ type: "start" });
          }}
          className={cn("h-6 w-6 shrink-0", ROW_ICON_HIT)}
        >
          <SquareCheck aria-hidden="true" className="h-3.5 w-3.5" />
        </Button>
      );
    }
    if (action !== "newChat" || !readable || !status.enabled) return null;
    const label = t("chat.sidebar.newChat");
    return (
      <StartChatButton
        key={action}
        status={status}
        label={label}
        iconOnly
        title={label}
        pending={starting}
        onStart={startConversation}
        variant="ghost"
        size="icon"
        onKeyDown={(event) => {
          if (event.key === "Enter" && event.repeat) event.preventDefault();
        }}
        className={cn("h-6 w-6 shrink-0", ROW_ICON_HIT)}
      >
        <Plus aria-hidden="true" className="h-3.5 w-3.5" />
      </StartChatButton>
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
    if (list.data.length === 0) return <p className={MESSAGE_CLASS}>{t(status.available ? "chat.sidebar.empty" : "chat.unavailable.title")}</p>;
    if (selection.active) {
      return (
        <ul className="space-y-0.5">
          {list.data.map((conversation) => (
            <SelectableConversationRow
              key={conversation.id}
              conversation={conversation}
              checked={selection.keys.has(conversationSelectionKey(conversation.id))}
              running={runningIds.includes(conversation.id)}
              onToggle={toggleRow}
            />
          ))}
        </ul>
      );
    }
    return (
      <ul className="space-y-0.5">
        {list.data.map((conversation) => (
          <ConversationRow
            key={conversation.id}
            conversation={conversation}
            open={conversation.id === openId}
            running={runningIds.includes(conversation.id)}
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

  function renderHeader(): ReactNode {
    if (!selection.active) {
      return (
        <>
          <span className="flex h-6 min-w-0 flex-1 items-center px-2 text-[11px] font-semibold tracking-wide text-muted-foreground">
            <span className="truncate">{t(tabSpec("chat").labelKey)}</span>
          </span>
          {tabSpec("chat").actions.map(renderAction)}
        </>
      );
    }
    const endSelecting = () => {
      focusAfterRef.current = "select";
      updateSelection({ type: "end" });
    };
    const countText = t("chat.select.selected", { count: selectedCount });
    if (wide) {
      const allState = selectAllState(order, selection.keys);
      return (
        <>
          <Button
            ref={doneButtonRef}
            type="button"
            variant="ghost"
            size="icon"
            aria-label={t("trash.exitSelect")}
            title={t("trash.exitSelect")}
            onClick={endSelecting}
            className="h-6 w-6 shrink-0"
          >
            <X aria-hidden="true" className="h-3.5 w-3.5" />
          </Button>
          <SelectAllCheckbox
            state={allState}
            // The list was refetched to nothing while selecting.
            disabled={order.length === 0}
            onToggle={() => updateSelection(allState === "all" ? { type: "clear" } : { type: "setAll", keys: order })}
            label={t("trash.selectAll")}
            title={allState === "all" ? t("trash.deselectAll") : t("trash.selectAll")}
          />
          <span className="flex h-6 min-w-0 flex-1 items-center px-1 text-[11px] font-semibold tracking-wide text-brand-on-soft">
            <span className="truncate" title={countText}>
              {countText}
            </span>
          </span>
          <ChatSelectToolbar listRef={listRef} />
        </>
      );
    }
    const allSelected = order.length > 0 && selectedCount === order.length;
    return (
      <>
        <span className="flex h-6 min-w-0 flex-1 items-center px-2 text-[11px] font-semibold tracking-wide text-brand-on-soft">
          <span className="truncate">{countText}</span>
        </span>
        <Button
          type="button"
          variant="ghost"
          size="sm"
          // The list was refetched to nothing while selecting.
          disabled={order.length === 0}
          onClick={() => updateSelection(allSelected ? { type: "clear" } : { type: "setAll", keys: order })}
          className={cn("h-6 px-2 text-xs", ROW_ICON_HIT)}
        >
          {allSelected ? t("trash.deselectAll") : t("trash.selectAll")}
        </Button>
        <Button
          ref={doneButtonRef}
          type="button"
          variant="outline"
          size="sm"
          onClick={endSelecting}
          className={cn("h-6 px-2 text-xs", ROW_ICON_HIT_BORDERED)}
        >
          {t("trash.done")}
        </Button>
      </>
    );
  }

  return (
    <div className="flex min-h-0 flex-1 flex-col" onKeyDown={handleKeyDown}>
      <div ref={headerRef} data-sidebar-header="" className={cn("flex items-center gap-0.5 pl-2 pr-2.75 pt-3 pb-1 pointer-coarse:pb-2.5", ROW_ICON_ROW, PHONE_LIST_HEADER_STICKY)}>
        {renderHeader()}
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
