import { memo, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { wikilinkHref, type ChatEndCode, type ChatMessageDto, type ChatMessageStatus } from "@knotebook/shared";
import { Button } from "@/components/ui/button";
import { toast } from "@/components/ui/toast";
import { copyText } from "@/lib/clipboard";
import { ChatText } from "./ChatText";
import { copyChatText } from "./chat-text";
import { endSentence } from "./end-text";

export const ChatQuestion = memo(function ChatQuestion({ text }: { text: string }) {
  return (
    <div className="ml-auto w-fit max-w-[85%] whitespace-pre-wrap rounded-lg bg-muted px-3 py-2 text-sm [overflow-wrap:anywhere]">{text}</div>
  );
});

interface ChatAnswerProps {
  text: string;
  status: ChatMessageStatus | null;
  code?: ChatEndCode;
  sources: ChatMessageDto["sources"];
  unavailableSources: number;
  streaming: boolean;
  /** The step rows of a question asked in this tab; answers read from the server have none. */
  steps?: ReactNode;
}

export const ChatAnswer = memo(function ChatAnswer({ text, status, code, sources, unavailableSources, streaming, steps }: ChatAnswerProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState(false);
  const shown = text !== "" || status !== null;
  const sentence = status !== null && status !== "complete" ? endSentence(code, text, t) : null;
  const statusWord = status === "stopped" ? t("chat.answer.stopped") : status === "error" && sentence === null ? t("chat.answer.error") : null;

  const copy = async () => {
    if (await copyText(copyChatText(text, window.location.origin))) {
      setCopied(true);
      toast({ title: t("chat.copy.done") });
    } else {
      toast({ title: t("note.blockCopy.failed"), variant: "destructive" });
    }
  };

  return (
    <div className="space-y-2">
      {steps}
      {shown && <p className="text-xs text-muted-foreground">{t("chat.answer.label")}</p>}
      {text !== "" && <ChatText text={text} className="text-sm leading-relaxed" />}
      {(statusWord !== null || sentence !== null) && (
        <p className="text-sm text-muted-foreground">
          {statusWord !== null && <span className="font-medium">{statusWord}</span>}
          {statusWord !== null && sentence !== null && " "}
          {sentence}
        </p>
      )}
      {!streaming && text.trim() !== "" && (
        <div className="flex flex-wrap items-center gap-2">
          <Button type="button" variant="ghost" size="sm" onClick={() => void copy()}>
            {t("chat.copy.button")}
          </Button>
          {copied && <p className="text-xs text-muted-foreground">{t("chat.copy.pasteRulesHint")}</p>}
        </div>
      )}
      {(sources.length > 0 || unavailableSources > 0) && (
        <div className="text-xs text-muted-foreground">
          <p>{t("chat.answer.read")}</p>
          {sources.length > 0 && (
            <ul className="mt-1 space-y-0.5">
              {sources.map((source, i) => (
                <li key={`${source.noteId}:${i}`}>
                  <Link to={wikilinkHref(source.noteId, "")} className="underline underline-offset-2">
                    <bdi>{source.title.trim() === "" ? t("note.titlePlaceholder") : source.title}</bdi>
                  </Link>
                </li>
              ))}
            </ul>
          )}
          {unavailableSources > 0 && <p className="mt-1">{t("chat.answer.unavailableSources", { count: unavailableSources })}</p>}
        </div>
      )}
    </div>
  );
});
