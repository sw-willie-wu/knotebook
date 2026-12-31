import { Fragment, memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";
import type { ChatMessageDto, ChatNoteDto, ChatNoteEditsDto, ChatStatusDto } from "@knotebook/shared";
import { CornerStack } from "@/components/CornerStack";
import { useContentWidth } from "@/components/note-width";
import { conversationColumn } from "@/components/ui/article-column";
import { Button } from "@/components/ui/button";
import { ABOVE_BACKLINKS_ROW } from "@/components/ui/rows";
import { FLOATING_PANEL_BOTTOM_ROW } from "@/components/versions/versions-panel-width";
import { useChatHolder } from "@/lib/chat-holder";
import { chatHistoryIdx, chatPlace, rememberChatPlace } from "@/lib/chat-return";
import { useIsPhone } from "@/lib/layout-tiers";
import { usePanelFloats } from "@/lib/panel-placement";
import { useReferences } from "@/lib/references-context";
import type { OpenChatState } from "@/lib/note-page-controls";
import { cn } from "@/lib/utils";
import { useConversationQuery } from "./chat-api";
import { ChatEditsCard, type ChatEditsLinkState } from "./ChatEditsCard";
import { ChatInput } from "./ChatInput";
import { ChatAnswer, ChatQuestion } from "./ChatMessage";
import { NoteCard } from "./notes/NoteCard";
import { SaveAsNote } from "./notes/SaveAsNote";
import { answerStep, RunSteps, StoredRecord } from "./RunSteps";
import type { ChatRun } from "./store";
import { useChatStore } from "./use-chat-store";
import { useConversationScope } from "./use-conversation-scope";
import { useMarkRead } from "./use-mark-read";
import { OmittedLine, SummaryDivider } from "./SummaryDivider";

export type ConversationItem =
  | { kind: "message"; message: ChatMessageDto }
  | { kind: "run"; run: ChatRun; key: string; question: string; stored: ChatMessageDto | null };

/**
 * Stored messages in order, with each question asked in this tab drawn at its stored question (matched by `userMessageId`,
 * since a stopped run has no `messageId`) and taking the assistant message right after it. A question the server hasn't
 * shown yet goes at the end, so it is never drawn twice.
 */
export function conversationItems(messages: readonly ChatMessageDto[], runs: readonly ChatRun[]): ConversationItem[] {
  const byQuestion = new Map<string, number>();
  runs.forEach((run, r) => {
    if (run.userMessageId !== null) byQuestion.set(run.userMessageId, r);
  });
  const placed = new Set<number>();
  const items: ConversationItem[] = [];
  for (let i = 0; i < messages.length; i++) {
    const message = messages[i]!;
    const r = message.role === "user" ? byQuestion.get(message.id) : undefined;
    const run = r === undefined ? undefined : runs[r];
    if (r === undefined || run === undefined) {
      items.push({ kind: "message", message });
      continue;
    }
    const after = messages[i + 1];
    const answer = after?.role === "assistant" ? after : null;
    if (answer !== null) i++;
    placed.add(r);
    items.push({ kind: "run", run, key: `run:${r}`, question: message.text, stored: answer ?? run.stored });
  }
  runs.forEach((run, r) => {
    if (!placed.has(r)) items.push({ kind: "run", run, key: `run:${r}`, question: run.question, stored: run.stored });
  });
  return items;
}

/** The stored messages an item draws: a run shows its question and its answer as one. */
function messageIds(item: ConversationItem): (string | null | undefined)[] {
  return item.kind === "message" ? [item.message.id] : [item.run.userMessageId, item.stored?.id, item.run.end?.messageId];
}

interface AnswerNoteProps {
  conversationId: string;
  linkState: OpenChatState | undefined;
}

/** The answer's note, or for a stored answer without one the button that saves it as a note. */
function answerNote(note: ChatNoteDto | undefined, stored: ChatMessageDto | null, canSave: boolean, props: AnswerNoteProps) {
  if (note !== undefined) return { card: <NoteCard note={note} {...props} /> };
  if (!canSave || stored === null || stored.status === "error" || stored.text.trim() === "") return {};
  return { actions: <SaveAsNote messageId={stored.id} text={stored.text} {...props} /> };
}

/** The changes an answer made or suggested take the place of the list of what was read, as a note does. */
function answerEdits(edits: ChatNoteEditsDto[] | undefined, text: string, linkState: ChatEditsLinkState, fresh?: ChatNoteEditsDto[]) {
  return edits?.length ? { card: <ChatEditsCard edits={edits} withoutText={text.trim() === ""} linkState={linkState} fresh={fresh} /> } : {};
}

const RunItem = memo(function RunItem({
  conversationId,
  canSave,
  run,
  question,
  stored,
  linkState,
  editsLinkState,
  onRecordToggle,
}: {
  conversationId: string;
  canSave: boolean;
  run: ChatRun;
  question: string;
  stored: ChatMessageDto | null;
  linkState: OpenChatState | undefined;
  editsLinkState: ChatEditsLinkState;
  onRecordToggle: () => void;
}) {
  const answer = answerStep(run.steps);
  const record = stored?.record;
  // A stored empty answer replaces the streamed one, so text streamed in that last step isn't the answer, as after a reload.
  const readSteps = answer !== null && stored?.text !== "" ? run.steps.filter((s) => s !== answer) : run.steps;
  const text = stored !== null ? stored.text : (answer?.text ?? "");
  const end = stored ?? run.end;
  return (
    <li className="space-y-3">
      <ChatQuestion text={question} />
      <ChatAnswer
        steps={
          <RunSteps
            steps={record?.steps ?? readSteps}
            cut={record?.cut}
            status={end?.status ?? null}
            answering={text.trim() !== ""}
            sources={stored?.sources}
            linkState={linkState}
            onToggle={onRecordToggle}
          />
        }
        text={text}
        status={end?.status ?? null}
        code={end?.code}
        sources={stored?.sources ?? []}
        unavailableSources={stored?.unavailableSources ?? 0}
        withoutReferences={(stored ?? run).withoutReferences}
        streaming={stored === null && run.phase !== "done"}
        linkState={linkState}
        readCut={stored?.readCut}
        searchCut={(stored ?? run).searchCut}
        {...answerNote(stored?.note ?? run.note, stored, canSave, { conversationId, linkState })}
        {...answerEdits(stored?.edits ?? run.edits, text, editsLinkState, run.endedOnScreen ? run.edits : undefined)}
      />
    </li>
  );
});

const StoredAnswer = memo(function StoredAnswer({
  conversationId,
  canSave,
  message,
  linkState,
  editsLinkState,
  onRecordToggle,
}: {
  conversationId: string;
  canSave: boolean;
  message: ChatMessageDto;
  linkState: OpenChatState | undefined;
  editsLinkState: ChatEditsLinkState;
  onRecordToggle: () => void;
}) {
  return (
    <li>
      <ChatAnswer
        steps={message.record && <StoredRecord record={message.record} sources={message.sources} linkState={linkState} onToggle={onRecordToggle} />}
        text={message.text}
        status={message.status}
        code={message.code}
        sources={message.sources}
        unavailableSources={message.unavailableSources}
        withoutReferences={message.withoutReferences}
        streaming={false}
        linkState={linkState}
        readCut={message.readCut}
        searchCut={message.searchCut}
        {...answerNote(message.note, message, canSave, { conversationId, linkState })}
        {...answerEdits(message.edits, message.text, editsLinkState)}
      />
    </li>
  );
});

const EXAMPLE_KEYS = ["chat.page.examples.0", "chat.page.examples.1", "chat.page.examples.2"] as const;
const NO_RUNS: readonly ChatRun[] = [];
const NO_MESSAGES: readonly ChatMessageDto[] = [];

interface ConversationViewProps {
  conversationId: string;
  placement: "page" | "panel";
  status: ChatStatusDto;
  /** Defaults to on for the page and off for the panel. */
  autoFocus?: boolean;
  /** The note the panel sits beside. */
  noteId?: string;
}

/** The caller owns a 404 for the conversation (it forgets it and shows its own page); here a 404 is only a line. */
export function ConversationView({ conversationId, placement, status, autoFocus, noteId }: ConversationViewProps) {
  const { t } = useTranslation();
  const { store, snapshot } = useChatStore();
  const userId = useChatHolder().userId ?? "";
  const content = useConversationQuery(userId, conversationId);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const runs = snapshot.runs[conversationId] ?? NO_RUNS;
  const messages = content.data?.messages ?? NO_MESSAGES;
  const items = useMemo(() => conversationItems(messages, runs), [messages, runs]);
  const summary = content.data?.summary;
  const omitted = content.data?.omitted;
  useMarkRead(conversationId, content.isFetching ? null : (messages.at(-1)?.id ?? null));
  const phone = useIsPhone();
  // On a phone a note has no chat panel, so a link only opens the note.
  const linkState = useMemo<OpenChatState | undefined>(() => (phone ? undefined : { openChat: conversationId }), [phone, conversationId]);
  const { key: entryKey } = useLocation();
  const editsLinkState = useMemo<ChatEditsLinkState>(
    () => (phone ? { fromChat: { id: conversationId, key: entryKey, idx: chatHistoryIdx() } } : { openChat: conversationId }),
    [phone, conversationId, entryKey],
  );
  const scope = useConversationScope(conversationId);
  const { nothingToRead } = scope;
  // The panel beside a note never lists the conversation's references; the page does while its references panel or sheet is open.
  const references = useReferences();
  const referencesShown = references.mode !== null;
  const panelFloats = usePanelFloats() && references.panelOpen;
  const confirmAdds = placement === "panel" || !referencesShown;
  const [width] = useContentWidth(placement === "page" ? { conversationId } : null);

  useEffect(() => {
    if (!(autoFocus ?? placement === "page")) return;
    const input = inputRef.current;
    if (input !== null && !input.disabled) {
      input.focus();
      input.setSelectionRange(input.value.length, input.value.length);
    } else listRef.current?.focus();
  }, [autoFocus, placement, conversationId]);

  const followRef = useRef(true);
  const countRef = useRef(0);
  const runCountRef = useRef(runs.length);
  const topRef = useRef(0);
  const observedWidthRef = useRef(0);
  const remembers = phone && placement === "page";
  // Where this history entry was left. Held until the person scrolls: answers reach their full height only after the first draw.
  const returnToRef = useRef<number | null | undefined>(undefined);
  if (returnToRef.current === undefined) returnToRef.current = remembers ? chatPlace(entryKey) : null;

  const placedHeightRef = useRef(0);
  const toPlace = useCallback((list: HTMLElement) => {
    if (returnToRef.current != null) {
      list.scrollTop = returnToRef.current;
      placedHeightRef.current = list.scrollHeight;
    } else if (followRef.current) list.scrollTop = list.scrollHeight;
  }, []);
  const rememberPlace = useCallback(() => {
    if (remembers) rememberChatPlace(entryKey, returnToRef.current ?? (followRef.current ? null : topRef.current));
  }, [remembers, entryKey]);

  useLayoutEffect(() => {
    followRef.current = true;
    countRef.current = 0;
  }, [conversationId]);
  useLayoutEffect(() => rememberPlace(), [rememberPlace]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (list === null) return;
    // A new question always brings the list to the bottom; a growing answer only while the person hasn't scrolled up.
    if (items.length !== countRef.current) {
      followRef.current = true;
    }
    // Not the item count: the stored messages can be read again after the runs of this tab are already shown.
    if (runs.length > runCountRef.current) returnToRef.current = null;
    runCountRef.current = runs.length;
    countRef.current = items.length;
    toPlace(list);
    // The notice above the box, and a box narrowed beside the panel, take height from the list; another width wraps its text anew.
  }, [items, runs.length, nothingToRead, panelFloats, width, toPlace]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (list === null || typeof ResizeObserver === "undefined") return;
    // The formatted answer is drawn a moment after its text arrives, and the lines around the question box can wrap: neither is a new item.
    const observer = new ResizeObserver(() => {
      observedWidthRef.current = list.clientWidth;
      toPlace(list);
    });
    observer.observe(list);
    observer.observe(list.firstElementChild!);
    return () => observer.disconnect();
  }, [toPlace]);

  const onScroll = () => {
    const list = listRef.current;
    if (list === null) return;
    if (returnToRef.current != null) {
      // Content that grew above moved the list, by the browser's scroll anchoring; the observer puts it back.
      if (list.scrollHeight !== placedHeightRef.current) return;
      const reached = Math.min(returnToRef.current, list.scrollHeight - list.clientHeight);
      if (Math.abs(list.scrollTop - reached) <= 1) return;
      returnToRef.current = null;
    }
    // At a new width the browser's scroll anchoring moves the list before the observer above has run: the person didn't scroll, and the observer goes to the end.
    if (followRef.current && list.clientWidth !== observedWidthRef.current) {
      topRef.current = list.scrollTop;
      return;
    }
    const left = list.scrollHeight - list.scrollTop - list.clientHeight;
    // Any step up stops following, however small: the next piece of text would otherwise undo a slow scroll before it gets 32 px away. A list that got shorter moves up too, but stays at its end.
    followRef.current = left < 1 || (left < 32 && list.scrollTop >= topRef.current);
    topRef.current = list.scrollTop;
    rememberPlace();
  };

  // A scroll event alone can't tell the person from scroll anchoring while the answer is growing.
  const onUserScroll = () => {
    const list = listRef.current;
    if (list === null || returnToRef.current === null) return;
    returnToRef.current = null;
    followRef.current = false;
    topRef.current = list.scrollTop;
  };

  const onRecordToggle = useCallback(() => {
    const list = listRef.current;
    if (list === null) return;
    returnToRef.current = null;
    // Rows opened at the end of the list are what the person wants to see now: following would push them up out of view.
    followRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < 1;
    topRef.current = list.scrollTop;
    rememberPlace();
  }, [rememberPlace]);

  const fillExample = (text: string) => {
    store.setDraft(conversationId, text);
    inputRef.current?.focus();
  };

  // A server from before notes could be saved doesn't send `writing`.
  const canSave = status.writing !== undefined;
  const page = placement === "page";
  // The page scrolls at the card's edge, so its column sits inside the scroll area; the box below leaves the same gutter to line up with it.
  const column = page ? conversationColumn(width) : undefined;

  return (
    <div className="relative flex h-full min-h-0 flex-col">
      <div
        ref={listRef}
        tabIndex={-1}
        role="region"
        aria-label={t("sidebar.chat")}
        data-note-text={page || undefined}
        onScroll={onScroll}
        onWheel={onUserScroll}
        onTouchMove={onUserScroll}
        className={cn("min-h-0 flex-1 overflow-y-auto pt-4 pb-1 outline-none", page ? "sm:[scrollbar-gutter:stable]" : "px-3")}
      >
        <div className={column}>
          {content.isPending && items.length === 0 && <p className="text-sm text-muted-foreground">{t("app.loading")}</p>}
          {content.isError && content.data === undefined && (
            <div className="space-y-2 text-sm">
              <p>{content.error.status === 404 ? t("chat.page.notFound") : t("errors.fallback")}</p>
              {content.error.status !== 404 && (
                <Button type="button" variant="outline" size="sm" onClick={() => void content.refetch()}>
                  {t("app.retry")}
                </Button>
              )}
            </div>
          )}
          {content.isSuccess && items.length === 0 && (
            <div className="space-y-3">
              <p className="text-sm text-muted-foreground">{t(scope.referencesOnly === true ? "chat.page.emptyReferencesOnly" : "chat.page.empty")}</p>
              {status.available && (
                <div className="flex flex-col items-start gap-2">
                  {EXAMPLE_KEYS.map((key) => (
                    <Button key={key} type="button" variant="outline" size="sm" className="h-auto whitespace-normal py-1.5 text-left" onClick={() => fillExample(t(key))}>
                      {t(key)}
                    </Button>
                  ))}
                </div>
              )}
            </div>
          )}
          {items.length > 0 && (
            <ol className="space-y-6">
              {items.map((item) => {
                const ids = messageIds(item);
                const key = item.kind === "run" ? item.key : item.message.id;
                return (
                  <Fragment key={key}>
                    {item.kind === "run" ? (
                      <RunItem conversationId={conversationId} canSave={canSave} run={item.run} question={item.question} stored={item.stored} linkState={linkState} editsLinkState={editsLinkState} onRecordToggle={onRecordToggle} />
                    ) : item.message.role === "user" ? (
                      <li>
                        <ChatQuestion text={item.message.text} />
                      </li>
                    ) : (
                      <StoredAnswer conversationId={conversationId} canSave={canSave} message={item.message} linkState={linkState} editsLinkState={editsLinkState} onRecordToggle={onRecordToggle} />
                    )}
                    {summary !== undefined && ids.includes(summary.throughMessageId) && (
                      <li>
                        <SummaryDivider summary={summary} linkState={linkState} onToggle={onRecordToggle} />
                      </li>
                    )}
                    {omitted !== undefined && ids.includes(omitted.throughMessageId) && (
                      <li>
                        <OmittedLine count={omitted.count} />
                      </li>
                    )}
                  </Fragment>
                );
              })}
            </ol>
          )}
        </div>
      </div>
      <div className={cn("shrink-0", page ? "pb-2" : "px-3 pb-2", page && (panelFloats ? FLOATING_PANEL_BOTTOM_ROW : "sm:pr-[var(--scrollbar-size)]"))}>
        <div className={page && panelFloats ? "px-4" : column}>
          {/* Keyed so a queued upload never goes to the next conversation the panel shows. */}
          <ChatInput key={conversationId} conversationId={conversationId} status={status} inputRef={inputRef} confirmAdds={confirmAdds} scope={scope} noteId={noteId} />
        </div>
      </div>
      {page && (
        <div className={cn("absolute inset-x-0", ABOVE_BACKLINKS_ROW)}>
          <CornerStack scrollRef={listRef} toggleLabel={t("chat.page.cornerToggle")} />
        </div>
      )}
    </div>
  );
}
