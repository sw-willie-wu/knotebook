import { useEffect, useId, useRef, type FormEvent, type KeyboardEvent, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { ChatStatusDto } from "@knotebook/shared";
import { Button } from "@/components/ui/button";
import { isTouch } from "@/lib/layout-tiers";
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

const TEXTAREA_CLASS =
  "block max-h-60 min-h-20 w-full resize-y rounded-md border border-input bg-background px-3 py-2 text-sm pointer-coarse:text-base " +
  "placeholder:text-muted-foreground focus-visible:outline-none focus-visible:ring-1 focus-visible:ring-ring " +
  "disabled:cursor-not-allowed disabled:opacity-50";

interface ChatInputProps {
  conversationId: string;
  status: ChatStatusDto;
  inputRef: RefObject<HTMLTextAreaElement | null>;
}

export function ChatInput({ conversationId, status, inputRef }: ChatInputProps) {
  const { t } = useTranslation();
  const { store, snapshot } = useChatStore();
  const overId = useId();
  const errorId = useId();
  const busyId = useId();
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
  const onSubmit = (e: FormEvent) => {
    e.preventDefault();
    send();
  };
  const onKeyDown = (e: KeyboardEvent<HTMLTextAreaElement>) => {
    // Safari ends a composition with an Enter that already reports isComposing = false and keyCode 229.
    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
    // A touch keyboard has no Shift+Enter, so there Enter has to stay a new line; Send is the button.
    if (e.key === "Enter" && !e.shiftKey && !isTouch()) {
      e.preventDefault();
      send();
    }
  };
  const elsewhere = running !== null && !mine;
  const describedBy = [over ? overId : "", elsewhere ? busyId : "", error ? errorId : ""].filter(Boolean).join(" ");

  return (
    <form onSubmit={onSubmit} className="space-y-2">
      <textarea
        ref={inputRef}
        value={draft}
        onChange={(e) => store.setDraft(conversationId, e.target.value)}
        onKeyDown={onKeyDown}
        disabled={running !== null}
        rows={3}
        aria-label={t("chat.input.placeholder")}
        placeholder={t("chat.input.placeholder")}
        aria-invalid={over || undefined}
        aria-describedby={describedBy || undefined}
        className={TEXTAREA_CLASS}
      />
      <div className="flex flex-wrap items-center justify-end gap-2">
        {over && (
          <p id={overId} className="mr-auto text-xs text-destructive">
            {t("chat.input.over", { count: length - status.questionMaxChars })}
          </p>
        )}
        {elsewhere && (
          <p id={busyId} className="mr-auto text-xs text-muted-foreground">
            {cleanStepValue(busyName).trim() === "" ? t("errors.chat_busy") : sentenceWithValue(t, "chat.input.busyIn", "title", busyName)}
          </p>
        )}
        {mine && running?.phase === "sending" && <span className="text-xs text-muted-foreground">{t("chat.input.sending")}</span>}
        {/* Keyed apart so a focused Stop is removed, and the focus goes back to the input, instead of becoming Send. */}
        {mine ? (
          <Button key="stop" ref={stopRef} type="button" variant="outline" size="sm" onClick={() => store.stop()}>
            {t("chat.input.stop")}
          </Button>
        ) : (
          <Button key="send" type="submit" variant="brandDeep" size="sm" disabled={!canSend}>
            {t("chat.input.send")}
          </Button>
        )}
      </div>
      {error && (
        <p id={errorId} role="alert" className="text-sm text-destructive">
          {sendErrorText(error, t)}
        </p>
      )}
    </form>
  );
}
