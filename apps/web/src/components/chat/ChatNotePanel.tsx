import { Fragment, useEffect, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import type { ChatStatusDto } from "@knotebook/shared";
import { chatKeys, useChatStatus } from "@/api/ai-chat-status";
import { PaneResizeHandle } from "@/components/PaneResizeHandle";
import { focusFromCorner, useFocusCornerBubble } from "@/components/corner-stack-state";
import { Button } from "@/components/ui/button";
import { cardSurface } from "@/components/ui/card";
import { ArrowLeft, X } from "@/components/ui/icons";
import { Maximize } from "@/components/ui/icons-extra";
import {
  useVersionsPanelPlacement,
  VERSIONS_PANEL_WIDTH_DEFAULT,
  VERSIONS_PANEL_WIDTH_MAX,
  VERSIONS_PANEL_WIDTH_MIN,
  VERSIONS_PANEL_WIDTH_STEP,
  useSharedPanelWidth,
} from "@/components/versions/versions-panel-width";
import { useChatHolder } from "@/lib/chat-holder";
import { chatPath } from "@/lib/chat-path";
import { sameNoteId } from "@/lib/note-id";
import { cn } from "@/lib/utils";
import { useAddConversationReferencesMutation, useConversationQuery, useConversationReferencesQuery } from "./chat-api";
import { ChatNoteList } from "./ChatNoteList";
import { ConversationView } from "./ConversationView";
import { singleLineTitle } from "./relative-title";
import { ScopeSwitch } from "./ScopeSwitch";
import { getChatStore } from "./store";
import { useConversationScope } from "./use-conversation-scope";
import { chatErrorText } from "./use-delete-conversation";
import { sentenceNoteTitle, sentenceWithValue } from "./value-sentence";
import { PanelOwnerLabel } from "@/components/split/panel-owner";

const MESSAGE_CLASS = "px-3 py-2 text-sm text-muted-foreground";
const HEADER_BUTTON = "rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-accent-foreground";

function NotInReferences({ noteId, conversationId, onAdded }: { noteId: string; conversationId: string; onAdded: (hadFocus: boolean) => void }) {
  const { t } = useTranslation();
  const userId = useChatHolder().userId ?? "";
  const queryClient = useQueryClient();
  const references = useConversationReferencesQuery(userId, conversationId);
  const add = useAddConversationReferencesMutation(userId, conversationId);
  const boxRef = useRef<HTMLDivElement>(null);
  // While loading, or after a failed read, whether the note is there is unknown: say nothing rather than guess.
  if (references.status !== "success") return null;
  if (references.data.some((r) => r.kind === "note" && r.accessible && sameNoteId(r.noteId, noteId))) return null;
  return (
    <div ref={boxRef} className="shrink-0 space-y-2 border-b border-border px-3 py-2 text-sm">
      <p className="text-muted-foreground">{t("chat.panel.notInReferences")}</p>
      <Button
        type="button"
        variant="outline"
        size="sm"
        disabled={add.isPending}
        onClick={() =>
          add.mutate([{ kind: "note", noteId }], {
            onSuccess: () => onAdded(boxRef.current?.contains(document.activeElement) === true),
            // Chat turned off since the status was read answers 404 too: the refetched status closes the panel.
            onError: (err) => {
              if (err.status === 404) void queryClient.invalidateQueries({ queryKey: chatKeys.status(userId) });
            },
          })
        }
      >
        {t("chat.panel.addToReferences")}
      </Button>
      {add.isError && (
        <p role="alert" className="text-destructive">
          {chatErrorText(t, add.error)}
        </p>
      )}
    </div>
  );
}

/** The note page passes the panel controller's values in: this module must not import the controller, which lives in the note page's chunk. */
export function ChatNotePanel({
  noteId,
  noteTitle,
  conversationId,
  onSelect,
  onShowList,
  onClose,
  width,
  onWidthChange,
}: {
  noteId: string;
  noteTitle: string;
  conversationId: string | null;
  onSelect: (id: string) => void;
  onShowList: () => void;
  onClose: () => void;
  width: number;
  onWidthChange: (px: number, commit: boolean) => void;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const holder = useChatHolder();
  const userId = holder.userId ?? "";
  const store = getChatStore(holder, useQueryClient());
  const status = useChatStatus(holder.userId, { refetchOnMount: false, retryOnMount: false });
  const ready = status.data !== undefined && status.data.reason !== "reading_unavailable";
  const enabled = ready && conversationId !== null;
  const content = useConversationQuery(userId, conversationId ?? "", { enabled });
  const answerScope = useConversationScope(conversationId ?? "", { enabled });
  // A reread that answers 404 keeps the old data next to the error, so the data can't be what decides.
  const notFound = conversationId !== null && content.error?.status === 404;
  const { asideRef, shownWidth, handleWidthChange } = useSharedPanelWidth(width, onWidthChange);
  const placement = useVersionsPanelPlacement();
  const headingRef = useRef<HTMLHeadingElement>(null);
  const [listNotice, setListNotice] = useState<"notFound" | null>(null);
  // Dropped on a note or account change: the sentence names the note, and focus follows only a conversation picked or started here.
  const [addedFor, setAddedFor] = useState<string | null>(null);
  const [pickedFor, setPickedFor] = useState<string | null>(null);
  const scope = `${userId}\n${noteId}`;
  const [forScope, setForScope] = useState(scope);
  if (forScope !== scope) {
    setForScope(scope);
    setAddedFor(null);
    setPickedFor(null);
  }
  // Also when the note page opens a conversation here itself.
  if (conversationId !== null && listNotice !== null) setListNotice(null);

  // Opened from a bubble, or from a panel that just unmounted (focus is then on the page). The panel also remounts on every note switch
  // while it stays open: focus that is somewhere else stays there.
  useEffect(() => {
    if (focusFromCorner()) headingRef.current?.focus({ preventScroll: true });
  }, []);

  useEffect(() => {
    if (!notFound || conversationId === null) return;
    const hadFocus = asideRef.current?.contains(document.activeElement) === true;
    store.forgetConversation(conversationId);
    setListNotice("notFound");
    onShowList();
    if (hadFocus) headingRef.current?.focus({ preventScroll: true });
  }, [notFound, conversationId, store, onShowList, asideRef]);

  const open = (id: string, created: boolean) => {
    setAddedFor(created ? id : null);
    setPickedFor(id);
    onSelect(id);
  };
  const backToList = () => {
    setAddedFor(null);
    setPickedFor(null);
    onShowList();
    headingRef.current?.focus({ preventScroll: true });
  };
  const noteAdded = (id: string, hadFocus: boolean) => {
    setAddedFor(id);
    // The button that had the focus goes away with the hint, before or after this runs.
    if (hadFocus || document.activeElement === null || document.activeElement === document.body) headingRef.current?.focus({ preventScroll: true });
  };
  const focusBubble = useFocusCornerBubble();
  const close = () => {
    onClose();
    // As with Esc, the bubble takes the focus the ✕ had.
    requestAnimationFrame(() => focusBubble("chat-bubble"));
  };

  const heading =
    conversationId === null ? t("chat.panel.related") : content.data === undefined ? "" : singleLineTitle(content.data.title, t("chat.sidebar.untitled"));
  // One region that stays mounted, so a sentence put into it is announced; one that mounts with its text often isn't.
  let notice: ReactNode = null;
  if (conversationId === null && listNotice === "notFound") notice = t("chat.page.notFound");
  else if (conversationId !== null && addedFor === conversationId) notice = sentenceWithValue(t, "chat.panel.added", "title", sentenceNoteTitle(noteTitle, t));

  function renderBody(data: ChatStatusDto | undefined): ReactNode {
    if (data === undefined) return <p className={MESSAGE_CLASS}>{t("app.loading")}</p>;
    // Without the note editing service the server has no other chat route, so the list and the content would only answer 404.
    if (data.reason === "reading_unavailable") return <p className={MESSAGE_CLASS}>{t("chat.reason.reading_unavailable")}</p>;
    if (conversationId === null) return <ChatNoteList noteId={noteId} onPick={(id) => open(id, false)} onCreated={(id) => open(id, true)} />;
    return (
      <Fragment key={conversationId}>
        <NotInReferences key={noteId} noteId={noteId} conversationId={conversationId} onAdded={(hadFocus) => noteAdded(conversationId, hadFocus)} />
        <ConversationView conversationId={conversationId} placement="panel" status={data} autoFocus={pickedFor === conversationId} />
      </Fragment>
    );
  }

  return (
    <aside ref={asideRef} data-testid="chat-panel" aria-label={t("sidebar.chat")} tabIndex={-1} className={cn(cardSurface, "flex shrink-0 flex-col outline-none", placement)}>
      <div className="flex min-h-0 flex-1 flex-col overflow-hidden rounded-[inherit]">
        <div className="flex shrink-0 items-center justify-between gap-2 px-3 pt-3">
          <h2 ref={headingRef} tabIndex={-1} dir="auto" title={heading} className="min-h-5 min-w-0 flex-1 truncate text-sm font-semibold outline-none">
            {heading === "" ? <span className="sr-only">{t("app.loading")}</span> : heading}
          </h2>
          <div className="flex shrink-0 items-center gap-1">
            {conversationId !== null && (
              <>
                {content.data !== undefined && answerScope.referencesOnly !== undefined && (
                  <ScopeSwitch plain referencesOnly={answerScope.referencesOnly} onChange={answerScope.set} className={HEADER_BUTTON} />
                )}
                <button type="button" aria-label={t("chat.panel.backToList")} title={t("chat.panel.backToList")} onClick={backToList} className={HEADER_BUTTON}>
                  <ArrowLeft aria-hidden="true" className="h-4 w-4" />
                </button>
                <button
                  type="button"
                  aria-label={t("chat.panel.openAsPage")}
                  title={t("chat.panel.openAsPage")}
                  onClick={() => void navigate(chatPath(conversationId))}
                  className={HEADER_BUTTON}
                >
                  <Maximize aria-hidden="true" className="h-4 w-4" />
                </button>
              </>
            )}
            <button type="button" aria-label={t("chat.panel.close")} title={t("chat.panel.close")} onClick={close} className={HEADER_BUTTON}>
              <X aria-hidden="true" className="h-4 w-4" />
            </button>
          </div>
        </div>
        <PanelOwnerLabel />
        <div role="status" data-testid="chat-panel-notice" className="shrink-0">
          {notice !== null && <p className="px-3 pt-2 text-sm text-muted-foreground">{notice}</p>}
        </div>
        <div data-testid="chat-panel-body" className="flex min-h-0 flex-1 flex-col">
          {renderBody(status.data)}
        </div>
      </div>
      <PaneResizeHandle
        width={shownWidth}
        onChange={handleWidthChange}
        min={VERSIONS_PANEL_WIDTH_MIN}
        max={VERSIONS_PANEL_WIDTH_MAX}
        defaultWidth={VERSIONS_PANEL_WIDTH_DEFAULT}
        step={VERSIONS_PANEL_WIDTH_STEP}
        edge="left"
        label={t("chat.panel.resize")}
        placementClassName="right-full"
      />
    </aside>
  );
}
