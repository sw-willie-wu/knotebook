import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import type { ChatWriteMode, ChatWritingDto } from "@knotebook/shared";
import { useChatStatus } from "@/api/ai-chat-status";
import { useLocation, useNavigate } from "react-router";
import { useChatHolder } from "@/lib/chat-holder";
import { loadChatChunk } from "@/lib/chat-chunk";
import { useRealLocation } from "@/lib/real-location";

export type HomeAskPhase = "idle" | "preparing" | "uploading";

export interface HomeAskRun {
  /** The text as it is now: an upload ends well after its file was chosen, and the person can type meanwhile. */
  text(): string;
  stillWanted(): boolean;
  /** As the screen shows it now: the default can change in Settings while a file uploads. */
  referencesOnly(): boolean | undefined;
  writeMode(): ChatWriteMode | undefined;
  setPhase(phase: Exclude<HomeAskPhase, "idle">): void;
}

/** `ok`: the text went into the new conversation and the box is cleared. Otherwise the text stays, with `message` under the box. */
export type HomeAskOutcome = { ok: true } | { ok: false; message: string | null };

export interface HomeAskState {
  text: string;
  setText(text: string): void;
  phase: HomeAskPhase;
  message: string | null;
  /** Whether the next conversation looks only in its references; undefined until the chat status loads. */
  referencesOnly: boolean | undefined;
  setReferencesOnly(referencesOnly: boolean): void;
  /** Undefined until the chat status loads, and when the server can't write notes from chat. */
  writing: ChatWritingDto | undefined;
  /** How the next conversation writes notes; undefined exactly when `writing` is. */
  writeMode: ChatWriteMode | undefined;
  setWriteMode(mode: ChatWriteMode): void;
  send(): void;
  /** One start at a time, whether from Send or from "+": `null` when another one is still running. */
  run(phase: Exclude<HomeAskPhase, "idle">, task: (run: HomeAskRun) => Promise<HomeAskOutcome>): Promise<HomeAskOutcome> | null;
}

export function useHomeAsk(initialText: string | (() => string) = ""): HomeAskState {
  const { t } = useTranslation();
  const holder = useChatHolder();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const shown = useLocation();
  // Under a settings, group or admin dialog this tree's location is the home page drawn behind it; the dialog is on the real one.
  const pathname = useRealLocation()?.pathname ?? shown.pathname;
  const [text, setText] = useState(initialText);
  const [phase, setPhase] = useState<HomeAskPhase>("idle");
  const [message, setMessage] = useState<string | null>(null);
  const status = useChatStatus(holder.userId, { refetchOnMount: false, retryOnMount: false }).data;
  // null follows the default, which can change while the home page is up.
  const [choice, setReferencesOnly] = useState<boolean | null>(null);
  const referencesOnly = choice ?? (status === undefined ? undefined : status.referencesOnlyByDefault === true);
  const writing = status?.writing;
  const [modeChoice, setWriteMode] = useState<ChatWriteMode | null>(null);
  const writeMode = writing && (modeChoice ?? writing.mode);
  // State alone lets a second press in the same tick through.
  const busy = useRef(false);
  const live = useRef({ mounted: false, pathname, shown: shown.pathname });
  const textRef = useRef(text);
  textRef.current = text;
  const referencesOnlyRef = useRef(referencesOnly);
  referencesOnlyRef.current = referencesOnly;
  const writeModeRef = useRef(writeMode);
  writeModeRef.current = writeMode;

  useEffect(() => {
    live.current.pathname = pathname;
    live.current.shown = shown.pathname;
  }, [pathname, shown.pathname]);

  useEffect(() => {
    const state = live.current;
    state.mounted = true;
    return () => {
      state.mounted = false;
    };
  }, []);

  function run(first: Exclude<HomeAskPhase, "idle">, task: (run: HomeAskRun) => Promise<HomeAskOutcome>): Promise<HomeAskOutcome> | null {
    if (busy.current) return null;
    busy.current = true;
    setPhase(first);
    setMessage(null);
    // The home page is also drawn for addresses no other page takes, so a start is tied to the address it began on.
    const startedAt = live.current.pathname;
    const handle: HomeAskRun = {
      text: () => textRef.current,
      referencesOnly: () => referencesOnlyRef.current,
      writeMode: () => writeModeRef.current,
      // The home page also stays mounted behind the route dialogs, so being mounted alone doesn't mean the person still sees it;
      // under one, the real address differs from the one this tree draws.
      stillWanted: () => live.current.mounted && live.current.pathname === startedAt && live.current.pathname === live.current.shown,
      setPhase,
    };
    return task(handle)
      .catch((): HomeAskOutcome => ({ ok: false, message: t("errors.fallback") }))
      .then((outcome) => {
        busy.current = false;
        // Every settle leaves "preparing": an ok result doesn't always mean the page navigated away.
        setPhase("idle");
        if (outcome.ok) {
          setText("");
          setReferencesOnly(null);
          setWriteMode(null);
        } else setMessage(outcome.message);
        return outcome;
      });
  }

  function send(): void {
    const question = text.trim();
    if (question === "") return;
    void run("preparing", (r) =>
      loadChatChunk().then(
        async (chat) => {
          const result = await chat.createAndOpenConversation({ holder, queryClient, navigate }, { question, referencesOnly, writeMode, stillWanted: r.stillWanted });
          return result.ok ? { ok: true } : { ok: false, message: result.message };
        },
        () => ({ ok: false, message: t("errors.fallback") }),
      ),
    );
  }

  return { text, setText, phase, message, referencesOnly, setReferencesOnly, writing, writeMode, setWriteMode, send, run };
}
