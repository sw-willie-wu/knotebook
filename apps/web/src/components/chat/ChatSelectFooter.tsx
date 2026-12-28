import { useEffect, useRef, useState, type KeyboardEvent, type MouseEvent, type ReactNode, type RefObject } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { useLocation, useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import type { ChatConversationsDeleteResultDto, ChatConversationSummaryDto } from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import { useChatHolder } from "@/lib/chat-holder";
import { SIDEBAR_SELECT_BUTTON } from "@/lib/sidebar-selection";
import { useSidebarTabActions, useSidebarTabState } from "@/lib/sidebar-tab";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Trash } from "@/components/ui/icons";
import { toast } from "@/components/ui/toast";
import { deleteConversations, rereadStatusAfterDelete, useConversationsQuery } from "./chat-api";
import { getChatStore } from "./store";
import { chatErrorText, openConversationId } from "./use-delete-conversation";

export const conversationSelectionKey = (id: string): string => `conversation:${id}`;

export function selectedConversationIds(list: readonly ChatConversationSummaryDto[], keys: ReadonlySet<string>): string[] {
  return list.flatMap((conversation) => (keys.has(conversationSelectionKey(conversation.id)) ? [conversation.id] : []));
}

/** Callers mount it only while selecting and render `dialog` themselves; `findList` is asked, from the Delete pressed, for the list to focus afterwards. */
function useChatSelectionDelete(findList: (opener: HTMLElement) => HTMLElement | null): {
  disabled: boolean;
  pending: boolean;
  onDelete: (event: MouseEvent<HTMLButtonElement>) => void;
  dialog: ReactNode;
} {
  const { t } = useTranslation();
  const holder = useChatHolder();
  const userId = holder.userId ?? "";
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  // Read when the answer arrives: the person may have opened another conversation meanwhile.
  const pathnameRef = useRef(pathname);
  pathnameRef.current = pathname;
  // The tab's panel already holds the list; entering select mode shouldn't read it again.
  const list = useConversationsQuery(userId, { refetchOnMount: false });
  const { selection } = useSidebarTabState();
  const { updateSelection } = useSidebarTabActions();
  const [open, setOpen] = useState(false);
  const [pending, setPending] = useState(false);
  // A late answer mustn't end a selection started again after this one ended.
  const mountedRef = useRef(true);
  const openerRef = useRef<HTMLElement | null>(null);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);

  const selectedIds = selectedConversationIds(list.data ?? [], selection.keys);

  function settle(result: ChatConversationsDeleteResultDto): void {
    // Already gone counts as deleted, as a single delete's 404 does.
    const gone = new Set([...result.deleted, ...result.skipped.flatMap((s) => (s.reason === "not_found" ? [s.id] : []))]);
    const busy = result.skipped.filter((s) => s.reason === "chat_busy").length;
    const store = getChatStore(holder, queryClient);
    for (const id of gone) {
      store.forgetConversation(id);
      queryClient.removeQueries({ queryKey: chatKeys.conversation(userId, id) });
      queryClient.removeQueries({ queryKey: chatKeys.references(userId, id) });
    }
    queryClient.setQueryData<ChatConversationSummaryDto[]>(chatKeys.conversations(userId), (old) => old?.filter((c) => !gone.has(c.id)));
    void queryClient.invalidateQueries({ queryKey: chatKeys.conversations(userId) });
    const openId = openConversationId(pathnameRef.current);
    if (openId !== null && gone.has(openId)) void navigate("/", { replace: true });
    rereadStatusAfterDelete(queryClient, userId);
    const busyText = t("chat.delete.busySkipped", { count: busy });
    toast(
      gone.size > 0
        ? { title: t("chat.delete.doneMany", { count: gone.size }), description: busy > 0 ? busyText : undefined }
        : { title: busyText, variant: "destructive" },
    );
  }

  async function confirm(): Promise<void> {
    const ids = selectedIds;
    // The list was refetched while the dialog was open and none of the ticked conversations is left.
    if (ids.length === 0) {
      setOpen(false);
      return;
    }
    setPending(true);
    let result: ChatConversationsDeleteResultDto;
    try {
      result = await deleteConversations(ids);
    } catch (err) {
      toast({ title: chatErrorText(t, err), variant: "destructive" });
      setPending(false);
      setOpen(false);
      return;
    }
    settle(result);
    setPending(false);
    setOpen(false);
    if (!mountedRef.current) return;
    const listElement = openerRef.current === null ? null : findList(openerRef.current);
    // The Delete pressed unmounts with the selection; commit that before focusing, or a key pressed meanwhile lands on body.
    flushSync(() => updateSelection({ type: "end" }));
    listElement?.focus();
  }

  const dialog = (
    <ConfirmDialog
      open={open}
      onOpenChange={setOpen}
      title={t("chat.delete.titleMany", { count: selectedIds.length })}
      description={t("chat.delete.bodyMany")}
      confirmLabel={t("chat.delete.confirm")}
      variant="destructive"
      pending={pending}
      dismissOnOutside={false}
      onConfirm={() => void confirm()}
      // No DialogTrigger, so Radix would drop the focus on body. After a delete the opener is gone and the list already has it.
      onCloseAutoFocus={(event) => {
        event.preventDefault();
        if (openerRef.current?.isConnected) openerRef.current.focus();
      }}
    />
  );

  return {
    disabled: selectedIds.length === 0 || pending,
    pending,
    onDelete: (event) => {
      openerRef.current = event.currentTarget;
      setOpen(true);
    },
    dialog,
  };
}

export function ChatSelectToolbar({ listRef }: { listRef: RefObject<HTMLElement | null> }) {
  const { t } = useTranslation();
  const { disabled, pending, onDelete, dialog } = useChatSelectionDelete(() => listRef.current);
  return (
    <>
      <div className="flex shrink-0 items-center gap-0.5" aria-busy={pending}>
        <Button
          type="button"
          variant="ghost"
          size="icon"
          aria-label={t("chat.select.delete")}
          title={t("chat.select.delete")}
          disabled={disabled}
          onClick={onDelete}
          className="h-6 w-6 shrink-0 text-destructive hover:bg-destructive/10 hover:text-destructive"
        >
          <Trash aria-hidden="true" className="h-3.5 w-3.5" />
        </Button>
      </div>
      {dialog}
    </>
  );
}

export function ChatSelectFooter() {
  const { t } = useTranslation();
  const { endSelectionIfActive } = useSidebarTabActions();
  const { disabled, onDelete, dialog } = useChatSelectionDelete(
    (opener) => opener.closest("[data-sidebar-instance]")?.querySelector<HTMLElement>("[data-sidebar-list]") ?? null,
  );

  // The bar isn't under the tab panel's root, whose handler ends selection on Esc.
  function handleKeyDown(event: KeyboardEvent<HTMLDivElement>): void {
    if (event.key !== "Escape") return;
    const shell = event.currentTarget.closest("[data-sidebar-instance]");
    let ended = false;
    flushSync(() => {
      ended = endSelectionIfActive();
    });
    if (!ended) return;
    event.preventDefault();
    shell?.querySelector<HTMLButtonElement>(SIDEBAR_SELECT_BUTTON)?.focus();
  }

  return (
    <>
      <div
        className="m-2 flex gap-1 max-sm:sticky max-sm:bottom-0 max-sm:z-20 max-sm:m-0 max-sm:border-t max-sm:border-border max-sm:bg-card max-sm:px-2 max-sm:pt-1.5 max-sm:pb-[calc(0.375rem+env(safe-area-inset-bottom))]"
        onKeyDown={handleKeyDown}
      >
        {/* Not outline: its hover fills brand-deep, which clashes with red text. */}
        <Button
          type="button"
          variant="ghost"
          className="min-w-0 flex-1 px-1.5 border border-input text-destructive hover:bg-destructive/10 hover:text-destructive"
          disabled={disabled}
          onClick={onDelete}
        >
          <Trash aria-hidden="true" className="h-4 w-4 shrink-0" />
          {t("chat.select.delete")}
        </Button>
      </div>
      {/* Outside the bar: Esc in the dialog only closes it. */}
      {dialog}
    </>
  );
}
