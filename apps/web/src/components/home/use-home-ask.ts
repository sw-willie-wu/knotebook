import { useEffect, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useQueryClient } from "@tanstack/react-query";
import { useLocation, useNavigate } from "react-router";
import { useChatHolder } from "@/lib/chat-holder";
import { loadChatChunk } from "@/lib/chat-chunk";

export type HomeAskPhase = "idle" | "preparing";

export interface HomeAskState {
  text: string;
  setText(text: string): void;
  phase: HomeAskPhase;
  message: string | null;
  send(): void;
}

export function useHomeAsk(): HomeAskState {
  const { t } = useTranslation();
  const holder = useChatHolder();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const { pathname } = useLocation();
  const [text, setText] = useState("");
  const [phase, setPhase] = useState<HomeAskPhase>("idle");
  const [message, setMessage] = useState<string | null>(null);
  // State alone lets a second press in the same tick through.
  const busy = useRef(false);
  const live = useRef({ mounted: false, pathname });

  useEffect(() => {
    live.current.pathname = pathname;
  }, [pathname]);

  useEffect(() => {
    const state = live.current;
    state.mounted = true;
    return () => {
      state.mounted = false;
    };
  }, []);

  function send(): void {
    const question = text.trim();
    if (busy.current || question === "") return;
    busy.current = true;
    setPhase("preparing");
    setMessage(null);
    loadChatChunk()
      .then(
        (chat) =>
          chat.createAndOpenConversation(
            { holder, queryClient, navigate },
            // The home page also stays mounted behind the route dialogs, so being mounted alone doesn't mean the person still sees it.
            { question, stillWanted: () => live.current.mounted && live.current.pathname === "/" },
          ),
        () => ({ ok: false as const, code: "internal", message: t("errors.fallback") }),
      )
      .then((result) => {
        busy.current = false;
        // Every settle leaves "preparing": an ok result doesn't always mean the page navigated away.
        setPhase("idle");
        if (result.ok) setText("");
        else setMessage(result.message);
      });
  }

  return { text, setText, phase, message, send };
}
