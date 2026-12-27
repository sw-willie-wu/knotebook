import { useCallback, useEffect, useMemo, useRef, useSyncExternalStore, type ReactNode, type RefObject } from "react";
import { notifyManager, useQueryClient, type UseMutationResult } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { ChatConversationDto, ChatStatusDto } from "@knotebook/shared";
import { chatKeys } from "@/api/ai-chat-status";
import type { ApiFail } from "@/api/client";
import { Composer } from "@/components/composer/Composer";
import { useSpaceFileUploads } from "@/components/references/use-space-file-uploads";
import { toast } from "@/components/ui/toast";
import type { ChatSendError } from "./store";
import { useChatHolder } from "@/lib/chat-holder";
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
    case "chat_answering_limit":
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

/** One usable name uses the single-conversation sentence, so at limit 1 the box and the server's refusal read alike; with none, only the limit is named. */
function runningSentence(t: TFunction, language: string, names: readonly string[]): ReactNode {
  const usable = names.filter((name) => cleanStepValue(name).trim() !== "");
  if (usable.length === 0) return t("errors.chat_answering_limit");
  if (usable.length === 1) return sentenceWithValue(t, "chat.input.busyIn", "title", usable[0]!);
  const list = new Intl.ListFormat(language, { type: "conjunction" }).format(usable.map(cleanStepValue));
  return sentenceWithValue(t, "chat.input.atLimit", "titles", list);
}

interface ChatInputProps {
  conversationId: string;
  status: ChatStatusDto;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** A toast confirms each add from "+": the conversation's references list isn't on screen. Read when the add succeeds. */
  confirmAdds?: boolean;
}

export function ChatInput({ conversationId, status, inputRef, confirmAdds = true }: ChatInputProps) {
  const { t, i18n } = useTranslation();
  const { store, snapshot } = useChatStore();
  const stopRef = useRef<HTMLButtonElement>(null);
  const mine = conversationId in snapshot.runningById;
  const running = mine ? snapshot.runningById[conversationId]! : null;
  const atLimit = !mine && snapshot.runningIds.length >= status.answeringMax;
  const wasMine = useRef(mine);
  const userId = useChatHolder().userId ?? "";
  const error = snapshot.sendError[conversationId];
  const listed = error?.code === "chat_answering_limit" ? (error.answering ?? []) : [];
  const nameIds = [...new Set([...(atLimit ? snapshot.runningIds : []), ...listed.map((a) => a.id)])];
  const queryClient = useQueryClient();
  // Cache only: the names must not cost a request while the input is already disabled. A string, so an unrelated cache change
  // doesn't re-render.
  const cachedTitlesJson = useSyncExternalStore(
    useCallback((onChange: () => void) => queryClient.getQueryCache().subscribe(notifyManager.batchCalls(onChange)), [queryClient]),
    () => JSON.stringify(nameIds.map((id) => queryClient.getQueryData<ChatConversationDto>(chatKeys.conversation(userId, id))?.title ?? null)),
  );
  const cachedTitles = JSON.parse(cachedTitlesJson) as (string | null)[];
  const nameOf = (id: string, title: string | null = null) =>
    cutName(
      singleLineTitle(title, "") ||
        singleLineTitle(cachedTitles[nameIds.indexOf(id)] ?? null, "") ||
        singleLineTitle(id in snapshot.runningById ? snapshot.runningById[id]!.question : null, ""),
    );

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
  const canSend = !mine && !atLimit && length > 0 && !over;

  const send = () => {
    if (canSend) store.ask(conversationId, draft.trim());
  };
  const hint = atLimit
    ? runningSentence(t, i18n.language, snapshot.runningIds.map((id) => nameOf(id)))
    : running?.phase === "sending"
      ? t("chat.input.sending")
      : null;
  const errorText =
    error === undefined
      ? null
      : error.code === "chat_answering_limit"
        ? runningSentence(t, i18n.language, listed.map((a) => nameOf(a.id, a.title)))
        : sendErrorText(error, t);

  return (
    <>
      <Composer
        value={draft}
        onChange={(value) => store.setDraft(conversationId, value)}
        onSubmit={send}
        canSend={canSend}
        disabled={mine || atLimit}
        running={mine ? { onStop: () => store.stop(conversationId), stopRef, label: t("chat.input.stop") } : null}
        overBy={over ? length - status.questionMaxChars : null}
        hint={hint}
        error={errorText}
        add={<ComposerAddMenu control={add} side="top" />}
        attachment={<UploadChips rows={uploads.rows} onDismiss={dismissChip} />}
        inputRef={inputRef}
      />
      <ComposerAddHost control={add} multiple onFiles={uploads.enqueue} owner={addOwner} addedItemIds={addedItemIds} />
    </>
  );
}
