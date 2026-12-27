import { memo, useEffect, useLayoutEffect, useMemo, useRef } from "react";
import { useTranslation } from "react-i18next";
import type { ChatMessageDto, ChatStatusDto } from "@knotebook/shared";
import { Button } from "@/components/ui/button";
import { useChatHolder } from "@/lib/chat-holder";
import { useIsPhone } from "@/lib/layout-tiers";
import { useReferences } from "@/lib/references-context";
import type { OpenChatState } from "@/lib/note-page-controls";
import { useConversationQuery } from "./chat-api";
import { ChatInput } from "./ChatInput";
import { ChatAnswer, ChatQuestion } from "./ChatMessage";
import { answerStep, RunSteps } from "./RunSteps";
import type { ChatRun } from "./store";
import { useChatStore } from "./use-chat-store";
import { useMarkRead } from "./use-mark-read";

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
    items.push({ kind: "run", run, key: `run:${r}`, question: message.text, stored: run.stored ?? answer });
  }
  runs.forEach((run, r) => {
    if (!placed.has(r)) items.push({ kind: "run", run, key: `run:${r}`, question: run.question, stored: run.stored });
  });
  return items;
}

const RunItem = memo(function RunItem({
  run,
  question,
  stored,
  linkState,
}: {
  run: ChatRun;
  question: string;
  stored: ChatMessageDto | null;
  linkState: OpenChatState | undefined;
}) {
  const answer = answerStep(run.steps);
  // A stored empty answer replaces the streamed one, so text streamed in that last step is grey, as after a reload.
  const greySteps = answer !== null && stored?.text !== "" ? run.steps.filter((s) => s !== answer) : run.steps;
  const end = stored ?? run.end;
  return (
    <li className="space-y-3">
      <ChatQuestion text={question} />
      <ChatAnswer
        steps={<RunSteps steps={greySteps} status={end?.status ?? null} />}
        text={stored !== null ? stored.text : (answer?.text ?? "")}
        status={end?.status ?? null}
        code={end?.code}
        sources={stored?.sources ?? []}
        unavailableSources={stored?.unavailableSources ?? 0}
        streaming={stored === null && run.phase !== "done"}
        linkState={linkState}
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
}

/** The caller owns a 404 for the conversation (it forgets it and shows its own page); here a 404 is only a line. */
export function ConversationView({ conversationId, placement, status, autoFocus }: ConversationViewProps) {
  const { t } = useTranslation();
  const { store, snapshot } = useChatStore();
  const userId = useChatHolder().userId ?? "";
  const content = useConversationQuery(userId, conversationId);
  const inputRef = useRef<HTMLTextAreaElement>(null);
  const listRef = useRef<HTMLDivElement>(null);
  const runs = snapshot.runs[conversationId] ?? NO_RUNS;
  const messages = content.data?.messages ?? NO_MESSAGES;
  const items = useMemo(() => conversationItems(messages, runs), [messages, runs]);
  useMarkRead(conversationId, content.isFetching ? null : (messages.at(-1)?.id ?? null));
  const phone = useIsPhone();
  // On a phone a note has no chat panel, so a link only opens the note.
  const linkState = useMemo<OpenChatState | undefined>(() => (phone ? undefined : { openChat: conversationId }), [phone, conversationId]);
  const inset = placement === "panel" ? "px-3" : "px-4";
  // The panel beside a note never lists the conversation's references; the page does while its references panel or sheet is open.
  const referencesShown = useReferences().mode !== null;
  const confirmAdds = placement === "panel" || !referencesShown;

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

  useLayoutEffect(() => {
    followRef.current = true;
    countRef.current = 0;
  }, [conversationId]);

  useLayoutEffect(() => {
    const list = listRef.current;
    if (list === null) return;
    // A new question always brings the list to the bottom; a growing answer only while the person hasn't scrolled up.
    if (items.length !== countRef.current) followRef.current = true;
    countRef.current = items.length;
    if (followRef.current) list.scrollTop = list.scrollHeight;
  }, [items]);

  const onScroll = () => {
    const list = listRef.current;
    if (list !== null) followRef.current = list.scrollHeight - list.scrollTop - list.clientHeight < 32;
  };

  const fillExample = (text: string) => {
    store.setDraft(conversationId, text);
    inputRef.current?.focus();
  };

  return (
    <div className="flex h-full min-h-0 flex-col">
      <div ref={listRef} tabIndex={-1} role="region" aria-label={t("sidebar.chat")} onScroll={onScroll} className={`min-h-0 flex-1 overflow-y-auto ${inset} py-4 outline-none`}>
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
            <p className="text-sm text-muted-foreground">{t("chat.page.empty")}</p>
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
            {items.map((item) =>
              item.kind === "run" ? (
                <RunItem key={item.key} run={item.run} question={item.question} stored={item.stored} linkState={linkState} />
              ) : item.message.role === "user" ? (
                <li key={item.message.id}>
                  <ChatQuestion text={item.message.text} />
                </li>
              ) : (
                <li key={item.message.id}>
                  <ChatAnswer
                    text={item.message.text}
                    status={item.message.status}
                    code={item.message.code}
                    sources={item.message.sources}
                    unavailableSources={item.message.unavailableSources}
                    streaming={false}
                    linkState={linkState}
                  />
                </li>
              ),
            )}
          </ol>
        )}
      </div>
      <div className={`shrink-0 ${inset} ${placement === "panel" ? "pb-3" : "pb-4"} pt-2`}>
        {/* Keyed so a queued upload never goes to the next conversation the panel shows. */}
        <ChatInput key={conversationId} conversationId={conversationId} status={status} inputRef={inputRef} confirmAdds={confirmAdds} />
      </div>
    </div>
  );
}
