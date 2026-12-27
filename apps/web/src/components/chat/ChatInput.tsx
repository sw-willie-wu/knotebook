import { useCallback, useEffect, useMemo, useRef, type RefObject } from "react";
import type { UseMutationResult } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { ChatStatusDto } from "@knotebook/shared";
import type { ApiFail } from "@/api/client";
import { Composer } from "@/components/composer/Composer";
import { useSpaceFileUploads } from "@/components/references/use-space-file-uploads";
import { toast } from "@/components/ui/toast";
import type { ChatSendError } from "./store";
import { useChatHolder } from "@/lib/chat-holder";
import { useConversationQuery } from "./chat-api";
import { ComposerAddHost, ComposerAddMenu, UploadChips, useComposerAdd, type ComposerAddOwner } from "./ComposerAddMenu";
import { singleLineTitle } from "./relative-title";
import { cleanStepValue } from "./step-text";
import { useChatReferencesOwner } from "./use-chat-references-owner";
import { useChatStore } from "./use-chat-store";
import { sentenceWithValue } from "./value-sentence";

type AddMutation<TData, TVariables> = Pick<UseMutationResult<TData, ApiFail, TVariables>, "mutate" | "isPending">;

function confirming<TData, TVariables>(mutation: AddMutation<TData, TVariables>, onAdded: () => void): AddMutation<TData, TVariables> {
  return {
    isPending: mutation.isPending,
    mutate: (variables, options) =>
      mutation.mutate(variables, {
        ...options,
        onSuccess: (...args) => {
          onAdded();
          options?.onSuccess?.(...args);
        },
      }),
  };
}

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
  /** A toast confirms each add from "+": the conversation's references list isn't on screen. Read when the add succeeds. */
  confirmAdds?: boolean;
}

export function ChatInput({ conversationId, status, inputRef, confirmAdds = true }: ChatInputProps) {
  const { t } = useTranslation();
  const { store, snapshot } = useChatStore();
  const stopRef = useRef<HTMLButtonElement>(null);
  const runningId = conversationId in snapshot.runningById ? conversationId : (snapshot.runningIds[0] ?? null);
  const running = runningId === null ? null : (snapshot.runningById[runningId] ?? null);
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

  const references = useChatReferencesOwner(conversationId);
  const add = useComposerAdd();
  const confirmRef = useRef(confirmAdds);
  confirmRef.current = confirmAdds;
  const mountedRef = useRef(true);
  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
    };
  }, []);
  const onAdded = useCallback(() => {
    if (confirmRef.current && mountedRef.current) toast({ title: t("chat.composer.added") });
  }, [t]);
  const uploads = useSpaceFileUploads(references.upload.send, {
    onUploaded: () => {
      references.upload.onUploaded();
      onAdded();
    },
    precheckCtx: references.upload.precheckCtx,
  });
  const dismissChip = (rowId: string) => {
    uploads.dismiss(rowId);
    // The ✕ goes away with its chip; without this, focus falls to the page.
    add.triggerRef.current?.focus();
  };
  const referenceList = references.list.data?.references;
  const addedItemIds = useMemo(
    () => new Set((referenceList ?? []).flatMap((r) => (r.accessible && r.kind !== "note" ? [r.itemId] : []))),
    [referenceList],
  );
  const addOwner: ComposerAddOwner = {
    space: references.space,
    noteCandidates: references.noteCandidates,
    pickNotesLabel: references.pickNotesLabel,
    useAdd: () => confirming(references.useAdd(), onAdded),
    useAddLink: () => confirming(references.useAddLink(), onAdded),
  };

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
    <>
      <Composer
        value={draft}
        onChange={(value) => store.setDraft(conversationId, value)}
        onSubmit={send}
        canSend={canSend}
        disabled={running !== null}
        running={mine ? { onStop: () => store.stop(conversationId), stopRef, label: t("chat.input.stop") } : null}
        overBy={over ? length - status.questionMaxChars : null}
        hint={hint}
        error={error ? sendErrorText(error, t) : null}
        add={<ComposerAddMenu control={add} side="top" />}
        attachment={<UploadChips rows={uploads.rows} onDismiss={dismissChip} />}
        inputRef={inputRef}
      />
      <ComposerAddHost control={add} multiple onFiles={uploads.enqueue} owner={addOwner} addedItemIds={addedItemIds} />
    </>
  );
}
