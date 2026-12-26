import { createContext, useContext, useEffect, useRef, useState, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Navigate, useParams } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import type { ChatStatusDto } from "@knotebook/shared";
import { useChatStatus } from "@/api/ai-chat-status";
import { SidebarDrawerButton } from "@/components/AppShell";
import { BackToListButton } from "@/components/BackToListButton";
import { LazyRouteLoading } from "@/components/ErrorBoundary";
import { NarrowTopBar } from "@/components/NarrowTopBar";
import { Button } from "@/components/ui/button";
import { cardSurface } from "@/components/ui/card";
import { articleColumn } from "@/components/ui/article-column";
import { HEADER_ICON_HIT } from "@/components/ui/hit-area";
import { Trash } from "@/components/ui/icons";
import { useNoteHeaderHeight } from "@/components/versions/floating-panel";
import { useVersionsPanelWidth } from "@/components/versions/versions-panel-width";
import { useChatHolder } from "@/lib/chat-holder";
import { chatPath } from "@/lib/chat-path";
import { ReferencesProvider } from "@/lib/references-context";
import { useSidebarTabActions } from "@/lib/sidebar-tab";
import { cn } from "@/lib/utils";
import { useConversationQuery, useConversationReferencesQuery } from "./chat-api";
import { ChatReferencesPanelSlot, ChatReferencesSheet, useChatReferencesController } from "./ChatReferences";
import { ConversationView } from "./ConversationView";
import { DeleteConversationDialog } from "./DeleteConversationDialog";
import { singleLineTitle } from "./relative-title";
import { getChatStore } from "./store";
import { useChatReferencesDismiss } from "./use-chat-references-dismiss";
import { useDeleteConversation } from "./use-delete-conversation";

const CARD = cn(cardSurface, "min-w-0 flex-1 overflow-y-auto max-sm:rounded-none max-sm:border-0 max-sm:pb-[env(safe-area-inset-bottom)]");

// True while focus is in the page, its dialogs included (React focus events follow the React tree through portals). A blur with no
// relatedTarget (the focused element removed, a click on empty space, another window) leaves it set: focus went to no other element.
const FocusInPage = createContext<RefObject<boolean> | null>(null);

function MessageText({ children }: { children: ReactNode }) {
  const focusInPage = useContext(FocusInPage);
  const ref = useRef<HTMLParagraphElement>(null);
  // Only when this replaces page content that held focus, which then fell to the body (the conversation takes focus as it opens,
  // so a not-found one counts); otherwise focus stays where it is, as on the note page, the sidebar included.
  useEffect(() => {
    const active = document.activeElement;
    if (focusInPage?.current === true && (active === null || active === document.body)) ref.current?.focus();
  }, [focusInPage]);
  return (
    <p ref={ref} tabIndex={-1} className="text-sm text-muted-foreground outline-none">
      {children}
    </p>
  );
}

function FocusInPageTracker({ children }: { children: ReactNode }) {
  const inPage = useRef(false);
  return (
    <FocusInPage.Provider value={inPage}>
      <div
        className="contents"
        onFocus={() => {
          inPage.current = true;
        }}
        onBlur={(event) => {
          if (event.relatedTarget !== null) inPage.current = false;
        }}
      >
        {children}
      </div>
    </FocusInPage.Provider>
  );
}

function PageMessage({ children }: { children: ReactNode }) {
  return (
    <div className={CARD}>
      <NarrowTopBar />
      <div className="p-6">{children}</div>
    </div>
  );
}

// Mounted with the row, so a row that comes back after the not-found page is measured again.
function HeaderHeight({ rowRef, headerRef }: { rowRef: RefObject<HTMLElement | null>; headerRef: RefObject<HTMLElement | null> }) {
  useNoteHeaderHeight(rowRef, headerRef);
  return null;
}

function ConversationPage({ id, status }: { id: string; status: ChatStatusDto }) {
  const { t } = useTranslation();
  const holder = useChatHolder();
  const userId = holder.userId ?? "";
  const store = getChatStore(holder, useQueryClient());
  const content = useConversationQuery(userId, id);
  const referenceList = useConversationReferencesQuery(userId, id);
  // A reread that answers 404 keeps the old data next to the error, so the data can't be what decides.
  const notFound = content.error?.status === 404;
  const references = useChatReferencesController(id);
  const toggleRef = useRef<HTMLButtonElement>(null);
  const { onKeyDown } = useChatReferencesDismiss(references, toggleRef);
  const panelWidth = useVersionsPanelWidth();
  const rowRef = useRef<HTMLDivElement>(null);
  const headerRef = useRef<HTMLDivElement>(null);
  const { deleteConversation, isPending: deletePending } = useDeleteConversation();
  const [deleteFor, setDeleteFor] = useState<string | null>(null);
  const deleteButtonRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    if (notFound) store.forgetConversation(id);
  }, [notFound, store, id]);

  if (notFound) {
    return (
      <PageMessage>
        <MessageText>{t("chat.page.notFound")}</MessageText>
      </PageMessage>
    );
  }

  const title = content.data === undefined ? "" : singleLineTitle(content.data.title, t("chat.sidebar.untitled"));
  const referencesShown = references.mode !== null;
  const deleteLabel = t("chat.sidebar.delete");

  return (
    <ReferencesProvider value={references}>
      <div ref={rowRef} onKeyDown={onKeyDown} className="relative flex min-h-0 min-w-0 flex-1 gap-3" style={panelWidth.style}>
        <div
          className={cn(
            cardSurface,
            "flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden max-sm:h-svh max-sm:rounded-none max-sm:border-0 max-sm:pb-[env(safe-area-inset-bottom)]",
          )}
        >
          {/* The observer reports the content box, so the measured wrapper has no padding or border. */}
          <div ref={headerRef} className="shrink-0">
          <header className="flex items-center gap-3 border-b border-border px-5 py-3 max-sm:gap-2 max-sm:px-3 max-sm:pt-[calc(0.75rem+env(safe-area-inset-top))]">
            <BackToListButton />
            <SidebarDrawerButton />
            <h1 dir="auto" title={title} className="min-h-6 min-w-0 flex-1 truncate text-base font-semibold">
              {title}
            </h1>
            <Button
              ref={toggleRef}
              type="button"
              variant="ghost"
              size="sm"
              aria-pressed={referencesShown}
              aria-expanded={referencesShown}
              onClick={() => (referencesShown ? references.close() : references.open())}
              className="shrink-0"
            >
              {referenceList.data === undefined
                ? t("chat.page.referencesToggleLoading")
                : t("chat.page.referencesToggle", { count: referenceList.data.length })}
            </Button>
            <Button
              ref={deleteButtonRef}
              type="button"
              variant="ghost"
              size="icon"
              aria-label={deleteLabel}
              title={deleteLabel}
              onClick={() => setDeleteFor(id)}
              className={cn("h-8 w-8 shrink-0", HEADER_ICON_HIT)}
            >
              <Trash aria-hidden="true" className="h-4 w-4" />
            </Button>
          </header>
          </div>
          <div className="flex min-h-0 flex-1 flex-col">
            <div className={cn(articleColumn(), "flex min-h-0 flex-1 flex-col")}>
              <ConversationView key={id} conversationId={id} placement="page" status={status} />
            </div>
          </div>
        </div>
        <ChatReferencesPanelSlot conversationId={id} width={panelWidth.width} onWidthChange={panelWidth.onChange} toggleRef={toggleRef} />
        <HeaderHeight rowRef={rowRef} headerRef={headerRef} />
      </div>
      <ChatReferencesSheet conversationId={id} returnFocusRef={toggleRef} />
      <DeleteConversationDialog
        open={deleteFor === id}
        pending={deletePending}
        // The hook leaves the page itself once the conversation is gone.
        onConfirm={() => {
          if (deleteFor !== null) void deleteConversation(deleteFor).then(() => setDeleteFor(null));
        }}
        onOpenChange={(open) => {
          if (!open) setDeleteFor(null);
        }}
        onCloseAutoFocus={(event) => {
          event.preventDefault();
          if (deleteButtonRef.current?.isConnected) deleteButtonRef.current.focus();
        }}
      />
    </ReferencesProvider>
  );
}

function ChatPageBody({ id }: { id: string }) {
  const { t } = useTranslation();
  const holder = useChatHolder();
  const status = useChatStatus(holder.userId);
  const data = status.data;
  const { showTab } = useSidebarTabActions();
  const on = data?.enabled === true;

  // The tab ignores this until the shell has the same status saying chat is on, hence the rerun when it turns on.
  useEffect(() => {
    if (on) showTab("chat", { reveal: false });
  }, [on, id, showTab]);

  // With data in hand a failed background refetch changes nothing: the open conversation stays.
  if (data === undefined) {
    if (!status.isError) return <LazyRouteLoading />;
    return (
      <PageMessage>
        <div role="alert" className="flex flex-col items-start gap-3">
          <p className="text-sm text-muted-foreground">{t("errors.fallback")}</p>
          <Button type="button" variant="outline" onClick={() => void status.refetch()}>
            {t("app.retry")}
          </Button>
        </div>
      </PageMessage>
    );
  }
  if (!data.enabled) {
    return (
      <PageMessage>
        <MessageText key="off">{t("chat.page.off")}</MessageText>
      </PageMessage>
    );
  }
  // Without the note editing service the server has no other chat route, so the content would only answer 404.
  if (data.reason === "reading_unavailable") {
    return (
      <PageMessage>
        <MessageText key="reading_unavailable">{t("chat.reason.reading_unavailable")}</MessageText>
      </PageMessage>
    );
  }
  return <ConversationPage id={id} status={data} />;
}

export function ChatPage() {
  const raw = useParams().id ?? "";
  // Ids are lower case on the server and in the list; a hand-typed upper-case URL would match neither the sidebar row nor the caches.
  const id = raw.toLowerCase();
  if (id !== raw) return <Navigate to={chatPath(id)} replace />;
  return (
    <FocusInPageTracker>
      <ChatPageBody id={id} />
    </FocusInPageTracker>
  );
}
