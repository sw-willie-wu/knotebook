import { useEffect, useRef, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { ChatStatusDto } from "@knotebook/shared";
import { Composer } from "@/components/composer/Composer";
import type { ChatSendError } from "./store";
import { useChatHolder } from "@/lib/chat-holder";
import { useConversationQuery } from "./chat-api";
import { singleLineTitle } from "./relative-title";
import { cleanStepValue } from "./step-text";
import { useChatStore } from "./use-chat-store";
import { sentenceWithValue } from "./value-sentence";

// Same cut as the server's conversation title: never half of a surrogate pair.
const BUSY_NAME_MAX = 200;

function cutName(s: string): string {
  if (s.length <= BUSY_NAME_MAX) return s;
  const code = s.charCodeAt(BUSY_NAME_MAX - 1);
  return s.slice(0, code >= 0xd800 && code <= 0xdbff ? BUSY_NAME_MAX - 1 : BUSY_NAME_MAX);
}

const REASON_KEYS: Record<NonNullable<ChatStatusDto["reason"]>, string> = {
  no_model: "chat.reason.no_model",
  anthropic_only: "chat.reason.anthropic_only",
  not_checked: "chat.reason.not_checked",
  reading_unavailable: "chat.reason.reading_unavailable",
};

export function chatReasonText(reason: ChatStatusDto["reason"], t: TFunction): string {
  return reason !== undefined && Object.hasOwn(REASON_KEYS, reason) ? t(REASON_KEYS[reason]) : t("errors.ai_chat_unavailable");
}

export function sendErrorText(error: ChatSendError, t: TFunction): string {
  switch (error.code) {
    case "chat_busy":
    case "conversation_full":
    case "invalid_body":
    case "not_found":
      return t(`errors.${error.code}`);
    case "too_many_requests":
      return t("chat.errors.rateLimited");
    case "provider_unavailable":
      return t("chat.errors.providerUnavailable");
    case "ai_chat_unavailable":
      return chatReasonText(error.reason, t);
    default:
      return t("errors.internal");
  }
}

interface ChatInputProps {
  conversationId: string;
  status: ChatStatusDto;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}

export function ChatInput({ conversationId, status, inputRef }: ChatInputProps) {
  const { t } = useTranslation();
  const { store, snapshot } = useChatStore();
  const stopRef = useRef<HTMLButtonElement>(null);
  const running = snapshot.running;
  // The server answers one question per person at a time, so any running question blocks this input; but Stop stops the
  // running one, so it is offered only where that question is.
  const mine = running !== null && running.conversationId === conversationId;
  const wasMine = useRef(mine);
  const userId = useChatHolder().userId ?? "";
  // Cache only: the name must not cost a request while the input is already disabled.
  const runningTitle = useConversationQuery(userId, running?.conversationId ?? "", { enabled: false }).data?.title ?? null;
  const busyName = cutName(singleLineTitle(runningTitle, "") || singleLineTitle(running?.question ?? null, ""));

  useEffect(() => {
    // Disabling the focused input leaves the focus on a disabled element (blurred to the page a frame later in Chromium),
    // and removing a focused Stop drops it to the page; put it back where the keyboard was.
    const active = document.activeElement;
    const lost = active === null || active === document.body || active === inputRef.current;
    if (lost && mine && !wasMine.current) stopRef.current?.focus();
    if (lost && !mine && wasMine.current) inputRef.current?.focus();
    wasMine.current = mine;
  }, [mine, inputRef]);

  if (!status.available) return <p className="text-sm text-muted-foreground">{chatReasonText(status.reason, t)}</p>;

  const draft = snapshot.drafts[conversationId] ?? "";
  const length = draft.trim().length;
  const over = length > status.questionMaxChars;
  const canSend = running === null && length > 0 && !over;
  const error = snapshot.sendError[conversationId];

  const send = () => {
    if (canSend) store.ask(conversationId, draft.trim());
  };
  const elsewhere = running !== null && !mine;
  const hint = elsewhere
    ? cleanStepValue(busyName).trim() === ""
      ? t("errors.chat_busy")
      : sentenceWithValue(t, "chat.input.busyIn", "title", busyName)
    : mine && running?.phase === "sending"
      ? t("chat.input.sending")
      : null;

  return (
    <Composer
      value={draft}
      onChange={(value) => store.setDraft(conversationId, value)}
      onSubmit={send}
      canSend={canSend}
      disabled={running !== null}
      running={mine ? { onStop: () => store.stop(), stopRef, label: t("chat.input.stop") } : null}
      overBy={over ? length - status.questionMaxChars : null}
      hint={hint}
      error={error ? sendErrorText(error, t) : null}
      inputRef={inputRef}
    />
  );
}
