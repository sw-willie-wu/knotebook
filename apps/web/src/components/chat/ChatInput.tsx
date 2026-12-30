import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useSyncExternalStore, type ReactNode, type RefObject } from "react";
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
import { runningName, runningSentence } from "./running-sentence";
import { RunProgress } from "./RunProgress";
import { ScopeNotice } from "./ScopeNotice";
import { ScopeSwitch } from "./ScopeSwitch";
import { UsageFooter } from "./UsageFooter";
import { useChatReferencesOwner } from "./use-chat-references-owner";
import { useChatStore } from "./use-chat-store";
import { useConversationWriteMode } from "./use-conversation-write-mode";
import type { ConversationScope } from "./use-conversation-scope";
import { WriteModeMenu } from "./WriteModeMenu";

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

interface ChatInputProps {
  conversationId: string;
  status: ChatStatusDto;
  inputRef: RefObject<HTMLTextAreaElement | null>;
  /** A toast confirms each add from "+": the conversation's references list isn't on screen. Read when the add succeeds. */
  confirmAdds?: boolean;
  scope: ConversationScope;
  /** The note the box sits beside; none on the chat page. */
  noteId?: string;
}

export function ChatInput({ conversationId, status, inputRef, confirmAdds = true, scope, noteId }: ChatInputProps) {
  const { t, i18n } = useTranslation();
  const { store, snapshot } = useChatStore();
  const writeMode = useConversationWriteMode(conversationId);
  const stopRef = useRef<HTMLButtonElement>(null);
  const mine = conversationId in snapshot.runningById;
  const running = mine ? snapshot.runningById[conversationId]! : null;
  const unavailable = !status.available;
  const atLimit = !mine && !unavailable && snapshot.runningIds.length >= status.answeringMax;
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
    runningName(title, cachedTitles[nameIds.indexOf(id)] ?? null, id in snapshot.runningById ? snapshot.runningById[id]!.question : null);

  useEffect(() => {
    // Disabling the focused input leaves the focus on a disabled element (blurred to the page a frame later in Chromium),
    // and removing a focused Stop drops it to the page; put it back where the keyboard was.
    const active = document.activeElement;
    const lost = active === null || active === document.body || active === inputRef.current;
    if (lost && mine && !wasMine.current) stopRef.current?.focus();
    if (lost && !mine && wasMine.current) inputRef.current?.focus();
    wasMine.current = mine;
  }, [mine, inputRef]);

  // Read before the browser moves the focus off the field it has just disabled.
  const focusedAtLimit = useRef(false);
  const off = atLimit || unavailable;
  useLayoutEffect(() => {
    if (off) {
      focusedAtLimit.current = document.activeElement === inputRef.current;
      return;
    }
    if (!focusedAtLimit.current) return;
    focusedAtLimit.current = false;
    const active = document.activeElement;
    if (active === null || active === document.body || active === inputRef.current) inputRef.current?.focus();
  }, [off, inputRef]);

  // The line under the box says why from here on; kept, the refusal would show again once chat can answer.
  const refusedAsUnavailable = unavailable && error?.code === "ai_chat_unavailable";
  useEffect(() => {
    if (refusedAsUnavailable) store.setDraft(conversationId, store.getSnapshot().drafts[conversationId] ?? "");
  }, [refusedAsUnavailable, store, conversationId]);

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

  const draft = snapshot.drafts[conversationId] ?? "";
  const length = draft.trim().length;
  const over = length > status.questionMaxChars;
  const condensing = snapshot.condensing[conversationId] === "working";
  const canSend = !mine && !condensing && !off && length > 0 && !over && scope.referencesOnly !== undefined;

  const send = () => {
    if (canSend) store.ask(conversationId, draft.trim(), undefined, noteId);
  };
  // The notice goes away with the button that was pressed, so "+" takes the focus first.
  const pickNotes = () => {
    add.triggerRef.current?.focus();
    add.setDialog("notes");
  };
  const lookInAllNotes = () => {
    add.triggerRef.current?.focus();
    scope.set(false);
  };
  const reason = chatReasonText(status.reason, t);
  let hint: ReactNode = null;
  // A draft stays in the field and hides the placeholder that says chat isn't available.
  if (unavailable) hint = draft === "" ? reason : t("chat.unavailable.withReason", { reason });
  else if (atLimit) hint = runningSentence(t, i18n.language, snapshot.runningIds.map((id) => nameOf(id)));
  const errorText =
    error === undefined || (unavailable && error.code === "ai_chat_unavailable")
      ? null
      : error.code === "chat_answering_limit"
        ? runningSentence(t, i18n.language, listed.map((a) => nameOf(a.id, a.title)))
        : sendErrorText(error, t);

  return (
    <>
      {scope.nothingToRead && !unavailable && <ScopeNotice onPickNotes={pickNotes} onUseAll={lookInAllNotes} />}
      <RunProgress run={running} condensing={snapshot.condensingHeard[conversationId]} />
      <Composer
        value={draft}
        onChange={(value) => store.setDraft(conversationId, value)}
        onSubmit={send}
        canSend={canSend}
        disabled={mine || off}
        placeholder={unavailable ? t("chat.unavailable.title") : undefined}
        running={mine ? { onStop: () => store.stop(conversationId), stopRef, label: t("chat.input.stop") } : null}
        overBy={over ? length - status.questionMaxChars : null}
        hint={hint}
        error={errorText}
        add={<ComposerAddMenu control={add} side="top" disabled={unavailable} />}
        tools={
          <>
            <ScopeSwitch referencesOnly={scope.referencesOnly} onChange={scope.set} disabled={unavailable} />
            {status.writing !== undefined && (
              <WriteModeMenu mode={writeMode.mode} groupsAutomatic={status.writing.groupsAutomatic} onChange={writeMode.set} side="top" disabled={unavailable} />
            )}
          </>
        }
        attachment={<UploadChips rows={uploads.rows} onDismiss={dismissChip} />}
        inputRef={inputRef}
      />
      <UsageFooter conversationId={conversationId} available={!unavailable} />
      <ComposerAddHost control={add} multiple onFiles={uploads.enqueue} owner={addOwner} addedItemIds={addedItemIds} />
    </>
  );
}
