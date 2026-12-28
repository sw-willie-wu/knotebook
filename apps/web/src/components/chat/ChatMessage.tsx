import { memo, useCallback, useContext, useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { parseSiteNoteHref, wikilinkHref, type ChatEndCode, type ChatMessageDto, type ChatMessageStatus } from "@knotebook/shared";
import { COPIED_FEEDBACK_MS } from "@/components/block-copy/copy-source";
import { HEADER_ICON_HIT } from "@/components/ui/hit-area";
import { Check, Copy } from "@/components/ui/icons";
import { RowIconButton } from "@/components/ui/row-icon-button";
import { toast } from "@/components/ui/toast";
import { isPlainLeftClick, useWikilinkActivate, type WikilinkClickTarget } from "@/components/wikilink/useWikilinkClick";
import { BlockAnchorContext } from "@/hooks/block-anchor-context";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { sameNoteId } from "@/lib/note-id";
import { useNoteNavigation } from "@/lib/note-navigation-context";
import type { OpenChatState } from "@/lib/note-page-controls";
import { ChatMarkdown } from "./ChatMarkdown";
import { ChatText } from "./ChatText";
import { copyChatText } from "./chat-text";
import { ANSWER_TEXT, QUESTION_TEXT } from "./chat-text-size";
import { endSentence } from "./end-text";
import { pasteHint } from "./paste-hint";
import { useAnswerTree } from "./use-answer-tree";

export const ChatQuestion = memo(function ChatQuestion({ text }: { text: string }) {
  return (
    <div className={cn("ml-auto w-fit max-w-[85%] whitespace-pre-wrap rounded-lg bg-muted px-3 py-2 [overflow-wrap:anywhere]", QUESTION_TEXT)}>{text}</div>
  );
});

interface ChatAnswerProps {
  text: string;
  status: ChatMessageStatus | null;
  code?: ChatEndCode;
  sources: ChatMessageDto["sources"];
  unavailableSources: number;
  /** The question was limited to references, and there was nothing in them to read. */
  withoutReferences?: boolean;
  streaming: boolean;
  /** What a question asked in this tab read; answers read from the server have none. */
  steps?: ReactNode;
  /** Navigation state for the answer's links to other notes. */
  linkState?: OpenChatState;
}

/**
 * A link to the note being viewed goes through the wikilink same-note path: navigating to `/notes/<id>` would leave the
 * note's canonical URL and remount the editor and the panel beside it.
 */
function useNoteLinks(linkState: OpenChatState | undefined) {
  const { open, link } = useNoteNavigation();
  const activate = useWikilinkActivate();
  const { currentNoteId } = useContext(BlockAnchorContext);
  const currentNoteTarget = useCallback(
    (href: string): WikilinkClickTarget | null => {
      if (currentNoteId === null) return null;
      const parsed = parseSiteNoteHref(href, window.location.origin);
      if (parsed?.path.kind !== "ref" || !sameNoteId(parsed.path.ref, currentNoteId)) return null;
      return { href, targetNoteId: parsed.path.ref, anchorBlockId: parsed.anchorBlockId, broken: false };
    },
    [currentNoteId],
  );
  const openLink = useCallback(
    (href: string) => {
      const target = currentNoteTarget(href);
      if (target !== null) activate(target);
      else open({ href, state: linkState });
    },
    [activate, currentNoteTarget, linkState, open],
  );
  const onSourceClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>, href: string) => {
      if (!isPlainLeftClick(event)) return;
      const target = currentNoteTarget(href);
      if (target === null) return;
      event.preventDefault();
      activate(target);
    },
    [activate, currentNoteTarget],
  );
  return { onNavigate: linkState === undefined && currentNoteId === null ? undefined : openLink, onSourceClick, link };
}

function sourceTitle(title: string, t: TFunction): string {
  // Same test as a Markdown label in an answer: a title of only spaces and format characters would be a link with nothing to click.
  return title.replace(/[\s\p{Cf}]/gu, "") === "" ? t("note.titlePlaceholder") : title;
}

const NO_TITLES: ReadonlyMap<string, string> = new Map();

export const ChatAnswer = memo(function ChatAnswer({ text, status, code, sources, unavailableSources, withoutReferences, streaming, steps, linkState }: ChatAnswerProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState<false | "toast" | "quiet">(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const { onNavigate, onSourceClick, link } = useNoteLinks(linkState);
  const hasText = text.trim() !== "";
  const tree = useAnswerTree(text, streaming);
  // While an answer streams, the caller passes a new empty list on every delta: a shared empty map keeps the blocks' memo working.
  const noteTitles = useMemo(
    () => (sources.length === 0 ? NO_TITLES : new Map(sources.map((s) => [s.noteId.toLowerCase(), sourceTitle(s.title, t)]))),
    [sources, t],
  );
  const sentence = status !== null && status !== "complete" ? endSentence(code, text, t) : null;
  const statusWord = status === "stopped" ? t("chat.answer.stopped") : status === "error" && sentence === null ? t("chat.answer.error") : null;

  const copy = async () => {
    if (await copyText(copyChatText(text, window.location.origin))) {
      setCopied(pasteHint.shown ? "quiet" : "toast");
      if (pasteHint.shown) return;
      pasteHint.shown = true;
      toast({ title: t("chat.copy.done"), description: t("chat.copy.pasteRulesHint") });
    } else {
      toast({ title: t("note.blockCopy.failed"), variant: "destructive" });
    }
  };

  return (
    <div className="group/answer space-y-2">
      {steps}
      {hasText && <p className="sr-only">{t("chat.answer.start")}</p>}
      {hasText && withoutReferences === true && <p className="text-xs text-muted-foreground">{t("chat.answer.withoutReferences")}</p>}
      {text !== "" &&
        (tree === null ? (
          <ChatText text={text} className={ANSWER_TEXT} onNavigate={onNavigate} noteTitles={noteTitles} />
        ) : (
          <div className={ANSWER_TEXT}>
            <ChatMarkdown tree={tree} onNavigate={onNavigate} noteTitles={noteTitles} />
          </div>
        ))}
      {(statusWord !== null || sentence !== null) && (
        <p className="text-sm text-muted-foreground">
          {statusWord !== null && <span className="font-medium">{statusWord}</span>}
          {statusWord !== null && sentence !== null && " "}
          {sentence}
        </p>
      )}
      {/* Always there, so that a copy without a toast is read out too. */}
      {!streaming && hasText && (
        <p aria-live="polite" className="sr-only">
          {copied === "quiet" ? t("chat.copy.done") : null}
        </p>
      )}
      {!streaming && hasText && (
        <RowIconButton
          label={t(copied ? "chat.copy.done" : "chat.copy.button")}
          icon={copied ? <Check aria-hidden="true" className="h-4 w-4" /> : <Copy aria-hidden="true" className="h-4 w-4" />}
          // Only see-through, never removed: it keeps its place, and the keyboard and screen readers reach it at any time.
          className={cn(
            "-ml-2 flex transition-opacity focus-visible:opacity-100 [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:opacity-100",
            copied !== false ? "opacity-100" : "opacity-0 group-hover/answer:opacity-100",
            HEADER_ICON_HIT,
          )}
          onClick={() => void copy()}
        />
      )}
      {(sources.length > 0 || unavailableSources > 0) && (
        <div className="text-xs text-muted-foreground">
          <p>{t("chat.answer.read")}</p>
          {sources.length > 0 && (
            <ul className="mt-1 space-y-0.5">
              {sources.map((source, i) => {
                const href = wikilinkHref(source.noteId, "");
                const noteLink = link({ href, noteId: source.noteId, state: linkState });
                return (
                  <li key={`${source.noteId}:${i}`}>
                    <Link
                      to={noteLink.to}
                      state={noteLink.state}
                      onClick={(e) => {
                        onSourceClick(e, href);
                        if (!e.defaultPrevented) noteLink.onClick(e);
                      }}
                      className="underline underline-offset-2"
                    >
                      <bdi>{sourceTitle(source.title, t)}</bdi>
                    </Link>
                  </li>
                );
              })}
            </ul>
          )}
          {unavailableSources > 0 && <p className="mt-1">{t("chat.answer.unavailableSources", { count: unavailableSources })}</p>}
        </div>
      )}
    </div>
  );
});
