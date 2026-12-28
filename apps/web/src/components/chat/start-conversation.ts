import type { QueryClient } from "@tanstack/react-query";
import type { NavigateFunction } from "react-router";
import type { ChatConversationDto, ChatStatusDto, ChatWriteMode, UserDto } from "@knotebook/shared";
import i18n from "@/i18n";
import { chatKeys } from "@/api/ai-chat-status";
import { ApiFail } from "@/api/client";
import type { ReferenceTargetBody } from "@/api/references";
import { SESSION_QUERY_KEY } from "@/auth/useSession";
import type { ChatHolder } from "@/lib/chat-holder";
import { chatPath } from "@/lib/chat-path";
import { toast } from "@/components/ui/toast";
import { addConversationReferences, createConversation, deleteConversation } from "./chat-api";
import { plainRunningSentence, runningName } from "./running-sentence";
import { getChatStore, type ChatStore } from "./store";
import { chatErrorText } from "./use-delete-conversation";

/**
 * `opened` is false when the caller no longer wanted it or the user changed: the conversation exists with the draft, nothing was asked
 * or opened. `joined` is set when this call got another caller's pending start; that caller reports the result.
 */
export type StartResult = ({ ok: true; id: string; opened: boolean } | { ok: false; code: string; message: string }) & { joined?: true };

export interface StartContext {
  holder: ChatHolder;
  queryClient: QueryClient;
  navigate: NavigateFunction;
}

export interface StartOptions {
  /** Asked as soon as the conversation exists. */
  question?: string;
  /** Left in the composer, not asked. Defaults to the question. */
  draft?: string;
  targets?: ReferenceTargetBody[];
  /** Without it, the new conversation takes the person's default. */
  referencesOnly?: boolean;
  /** Without it, the new conversation takes the person's default. */
  writeMode?: ChatWriteMode;
  /** Arrive with the references panel open (desktop only; the chat page ignores it on phones). */
  openReferences?: boolean;
  /**
   * When adding the targets fails: "open" opens the conversation anyway with a toast (the item is already saved in the library);
   * "deleteAndFail" deletes the new conversation and returns the error (a picker can show it and retry).
   */
  onAddFailed?: "open" | "deleteAndFail";
  /** Read after the draft is set: false keeps only the draft, so no question runs in a conversation the person never saw. */
  stillWanted?: () => boolean;
}

const EMPTY = "empty";
let intentSeq = 0;
const pending = new WeakMap<ChatHolder, Map<string, Promise<StartResult>>>();

const t = (key: string, options?: Record<string, unknown>) => i18n.t(key, options);

function atLimit(queryClient: QueryClient, userId: string, store: ChatStore): StartResult {
  const { runningIds, runningById } = store.getSnapshot();
  const names = runningIds.map((id) =>
    runningName(queryClient.getQueryData<ChatConversationDto>(chatKeys.conversation(userId, id))?.title ?? null, runningById[id]?.question ?? null),
  );
  return { ok: false, code: "chat_answering_limit", message: plainRunningSentence(t, i18n.language, names) };
}

const unexpected = (): StartResult => ({ ok: false, code: "internal", message: t("errors.fallback") });

function failureFrom(err: unknown, ctx: StartContext, userId: string, targetMayBeMissing = false): StartResult {
  // Chat was turned off since the status was read: the refetched status redraws the caller as not available.
  // With targets, a 404 can also mean a target is gone, which the refetch can't tell apart, so the specific sentence is kept.
  if (err instanceof ApiFail && err.status === 404) {
    void ctx.queryClient.invalidateQueries({ queryKey: chatKeys.status(userId) });
    return { ok: false, code: err.code, message: targetMayBeMissing ? chatErrorText(t, err) : t("errors.fallback") };
  }
  return { ok: false, code: err instanceof ApiFail ? err.code : "internal", message: chatErrorText(t, err) };
}

/** The holder is replaced when the session's user changes, and the session query changes first. */
function holderRetired(ctx: StartContext, userId: string): boolean {
  const user = ctx.queryClient.getQueryData<UserDto | null>(SESSION_QUERY_KEY);
  return user !== undefined && (user?.id ?? null) !== userId;
}

async function start(ctx: StartContext, o: StartOptions): Promise<StartResult> {
  const { holder, queryClient } = ctx;
  const userId = holder.userId;
  if (userId === null) return unexpected();
  const store = getChatStore(holder, queryClient);
  // Without a cached status the server decides; the draft is set before the question is asked, so a refusal keeps the text.
  const status = queryClient.getQueryData<ChatStatusDto>(chatKeys.status(userId));
  const answeringMax = status?.answeringMax;
  if (o.question !== undefined && answeringMax !== undefined && store.getSnapshot().runningIds.length >= answeringMax) return atLimit(queryClient, userId, store);

  const targets = o.targets ?? [];
  const [first] = targets;
  // One request: the server creates the conversation and its only reference together.
  const noteId = targets.length === 1 && first?.kind === "note" ? first.noteId : undefined;
  let id: string;
  try {
    ({ id } = await createConversation({ noteId, referencesOnly: o.referencesOnly, writeMode: o.writeMode }));
  } catch (err) {
    return failureFrom(err, ctx, userId, noteId !== undefined);
  }
  // A prefix: the sidebar's list and every note's list.
  const lists = chatKeys.conversations(userId);
  void queryClient.invalidateQueries({ queryKey: lists });

  if (targets.length > 0 && noteId === undefined) {
    try {
      queryClient.setQueryData(chatKeys.references(userId, id), await addConversationReferences(id, targets));
      void queryClient.invalidateQueries({ queryKey: lists });
    } catch (err) {
      if ((o.onAddFailed ?? "deleteAndFail") === "deleteAndFail") {
        await deleteConversation(id).catch(() => undefined);
        void queryClient.invalidateQueries({ queryKey: lists });
        return failureFrom(err, ctx, userId, true);
      }
      toast({ title: t("errors.chat_reference_not_added"), variant: "destructive" });
    }
  }

  const text = o.draft ?? o.question;
  // Before ask: a refused question stays in the composer only if it is the draft.
  if (text !== undefined && text !== "") store.setDraft(id, text);
  if (o.stillWanted?.() === false || holderRetired(ctx, userId)) return { ok: true, id, opened: false };
  if (o.question !== undefined) store.ask(id, o.question, o.writeMode ?? status?.writing?.mode);
  void ctx.navigate(chatPath(id), o.openReferences === true ? { state: { openReferences: true } } : undefined);
  return { ok: true, id, opened: true };
}

/**
 * Never rejects. A start with no question, draft or targets while another such start of the holder is pending shares its result,
 * marked `joined`, so pressing New conversation twice makes one; every other start runs alongside the pending ones. A question
 * is refused before anything is created when the cached status says the holder is at its answering limit, so its text stays
 * with the caller.
 */
export function createAndOpenConversation(ctx: StartContext, o: StartOptions = {}): Promise<StartResult> {
  const key = o.question === undefined && (o.draft ?? "") === "" && (o.targets?.length ?? 0) === 0 ? EMPTY : `intent-${++intentSeq}`;
  let starts = pending.get(ctx.holder);
  if (starts === undefined) pending.set(ctx.holder, (starts = new Map()));
  const shared = starts.get(key);
  if (shared !== undefined) return shared.then((result) => ({ ...result, joined: true }));
  const promise: Promise<StartResult> = start(ctx, o)
    .catch(unexpected)
    .finally(() => {
      if (starts.get(key) === promise) starts.delete(key);
    });
  starts.set(key, promise);
  return promise;
}
