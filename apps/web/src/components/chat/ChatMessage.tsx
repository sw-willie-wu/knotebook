import { memo, useCallback, useContext, useEffect, useMemo, useState, type MouseEvent, type ReactNode } from "react";
import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import { Link } from "react-router";
import { parseSiteNoteHref, wikilinkHref, type ChatEndCode, type ChatMessageDto, type ChatMessageStatus, type ChatReadCut, type SearchGroupKind } from "@knotebook/shared";
import { COPIED_FEEDBACK_MS } from "@/components/block-copy/copy-source";
import { HEADER_ICON_HIT } from "@/components/ui/hit-area";
import { Check, Copy } from "@/components/ui/icons";
import { CircleAlert } from "@/components/ui/icons-extra";
import { RowIconButton } from "@/components/ui/row-icon-button";
import { toast } from "@/components/ui/toast";
import { isPlainLeftClick, useWikilinkActivate, type WikilinkClickTarget } from "@/components/wikilink/useWikilinkClick";
import { BlockAnchorContext } from "@/hooks/block-anchor-context";
import { copyText } from "@/lib/clipboard";
import { cn } from "@/lib/utils";
import { sameNoteId } from "@/lib/note-id";
import { useNoteNavigation } from "@/lib/note-navigation-context";
import type { FromChatState } from "@/lib/chat-return";
import type { OpenChatState } from "@/lib/note-page-controls";
import { ChatMarkdown } from "./ChatMarkdown";
import { ChatText } from "./ChatText";
import { copyChatText } from "./chat-text";
import { ANSWER_TEXT, QUESTION_TEXT } from "./chat-text-size";
import { endSentence } from "./end-text";
import { pasteHint } from "./paste-hint";
import { useAnswerTree } from "./use-answer-tree";
import "./usage.css";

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
  steps?: ReactNode;
  /** The note the answer proposed or made. It names what was read, so the list below the answer is left out. */
  card?: ReactNode;
  /** Buttons after Copy. */
  actions?: ReactNode;
  /** Navigation state for the answer's links to other notes. */
  linkState?: OpenChatState;
  readCut?: ChatReadCut;
  searchCut?: readonly SearchGroupKind[];
}

/**
 * A link to the note being viewed goes through the wikilink same-note path: navigating to `/notes/<id>` would leave the
 * note's canonical URL and remount the editor and the panel beside it.
 */
export function useNoteLinks(linkState: OpenChatState | FromChatState | undefined) {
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
  const onNoteClick = useCallback(
    (event: MouseEvent<HTMLAnchorElement>, href: string) => {
      if (!isPlainLeftClick(event)) return;
      const target = currentNoteTarget(href);
      if (target === null) return;
      event.preventDefault();
      activate(target);
    },
    [activate, currentNoteTarget],
  );
  return { onNavigate: linkState === undefined && currentNoteId === null ? undefined : openLink, openLink, onNoteClick, link };
}

function sourceTitle(title: string, t: TFunction): string {
  // Same test as a Markdown label in an answer: a title of only spaces and format characters would be a link with nothing to click.
  return title.replace(/[\s\p{Cf}]/gu, "") === "" ? t("note.titlePlaceholder") : title;
}

const NO_TITLES: ReadonlyMap<string, string> = new Map();

/** For links that are only an address. A shared map while there are no sources keeps the blocks' memo working: an answer that streams passes a new empty list on every delta. */
export function useNoteTitles(sources: ChatMessageDto["sources"]): ReadonlyMap<string, string> {
  const { t } = useTranslation();
  return useMemo(() => (sources.length === 0 ? NO_TITLES : new Map(sources.map((s) => [s.noteId.toLowerCase(), sourceTitle(s.title, t)]))), [sources, t]);
}

export function NoteSourceLink({
  source,
  linkState,
  onFollow,
}: {
  source: ChatMessageDto["sources"][number];
  linkState: OpenChatState | undefined;
  /** A plain click is about to open the note in this tab. */
  onFollow?: () => void;
}) {
  const { t } = useTranslation();
  const { onNoteClick, link } = useNoteLinks(linkState);
  const href = wikilinkHref(source.noteId, "");
  const noteLink = link({ href, noteId: source.noteId, state: linkState });
  return (
    <Link
      to={noteLink.to}
      state={noteLink.state}
      onClick={(e) => {
        if (isPlainLeftClick(e)) onFollow?.();
        onNoteClick(e, href);
        if (!e.defaultPrevented) noteLink.onClick(e);
      }}
      className="underline underline-offset-2"
    >
      <bdi>{sourceTitle(source.title, t)}</bdi>
    </Link>
  );
}

interface AnswerTextProps {
  text: string;
  streaming?: boolean;
  onNavigate?: (href: string) => void;
  noteTitles?: ReadonlyMap<string, string>;
  /** In place of the size of an answer's text. */
  className?: string;
}

/** Text a model wrote, as the safe subset of Markdown: links to notes are the only elements in it that lead anywhere. */
export function AnswerText({ text, streaming = false, onNavigate, noteTitles, className = ANSWER_TEXT }: AnswerTextProps) {
  const tree = useAnswerTree(text, streaming);
  if (tree === null) return <ChatText text={text} className={className} onNavigate={onNavigate} noteTitles={noteTitles} />;
  return (
    <div className={className}>
      <ChatMarkdown tree={tree} onNavigate={onNavigate} noteTitles={noteTitles} />
    </div>
  );
}

// Only see-through, never removed: it keeps its place, and the keyboard and screen readers reach it at any time.
export const ANSWER_BUTTON_REVEAL =
  "opacity-0 transition-opacity group-hover/answer:opacity-100 focus-visible:opacity-100 [@media(hover:none)]:opacity-100 [@media(pointer:coarse)]:opacity-100";

export const ChatAnswer = memo(function ChatAnswer({ text, status, code, sources, unavailableSources, withoutReferences, streaming, steps, card, actions, linkState, readCut, searchCut = [] }: ChatAnswerProps) {
  const { t } = useTranslation();
  const [copied, setCopied] = useState<false | "toast" | "quiet">(false);
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), COPIED_FEEDBACK_MS);
    return () => clearTimeout(timer);
  }, [copied]);
  const { onNavigate } = useNoteLinks(linkState);
  const hasText = text.trim() !== "";
  const noteTitles = useNoteTitles(sources);
  const sentence = status !== null && status !== "complete" ? endSentence(code, text, t) : null;
  const statusWord = status === "stopped" ? t("chat.answer.stopped") : status === "error" && sentence === null ? t("chat.answer.error") : null;

  const listed = card === undefined && (sources.length > 0 || unavailableSources > 0);
  const cutWhy = readCut === "time" && !hasText && card === undefined ? "timeUnanswered" : readCut;
  const cutLine = readCut !== undefined && !streaming && (
    <p title={t(`chat.readCut.${cutWhy}`)} className="mt-1.5 flex items-center gap-[5px] text-xs text-muted-foreground">
      <CircleAlert className="size-3.5 shrink-0 text-(--kb-usage-mid)" />
      {t("chat.readCut.label")}
      <span className="sr-only">{t(`chat.readCut.${cutWhy}`)}</span>
    </p>
  );
  const searchCutLine = searchCut.length > 0 && !streaming && (hasText || card !== undefined) && (
    <p className="mt-1.5 flex items-start gap-[5px] text-xs text-muted-foreground">
      <CircleAlert className="mt-px size-3.5 shrink-0 text-(--kb-usage-mid)" />
      <span className="min-w-0">{t("chat.searchCut.line", { kinds: searchCut.map((kind) => t(`chat.searchCut.${kind}`)).join(t("chat.step.foundSeparator")) })}</span>
    </p>
  );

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
      {text !== "" && <AnswerText text={text} streaming={streaming} onNavigate={onNavigate} noteTitles={noteTitles} />}
      {(statusWord !== null || sentence !== null) && (
        <p className="text-sm text-muted-foreground">
          {statusWord !== null && <span className="font-medium">{statusWord}</span>}
          {statusWord !== null && sentence !== null && " "}
          {sentence}
        </p>
      )}
      {/* Above the buttons, which take up a row even while they are see-through. */}
      {card}
      {/* Always there, so that a copy without a toast is read out too. */}
      {!streaming && hasText && (
        <p aria-live="polite" className="sr-only">
          {copied === "quiet" ? t("chat.copy.done") : null}
        </p>
      )}
      {!streaming && hasText && (
        <div className="-ml-2 flex gap-1 pointer-coarse:gap-2">
          <RowIconButton
            label={t(copied ? "chat.copy.done" : "chat.copy.button")}
            icon={copied ? <Check aria-hidden="true" className="h-4 w-4" /> : <Copy aria-hidden="true" className="h-4 w-4" />}
            className={cn("flex", ANSWER_BUTTON_REVEAL, copied !== false && "opacity-100", HEADER_ICON_HIT)}
            onClick={() => void copy()}
          />
          {actions}
        </div>
      )}
      {listed && (
        <div className="text-xs text-muted-foreground">
          <p>{t("chat.answer.read")}</p>
          {sources.length > 0 && (
            <ul className="mt-1 space-y-0.5">
              {sources.map((source, i) => (
                <li key={`${source.noteId}:${i}`}>
                  <NoteSourceLink source={source} linkState={linkState} />
                </li>
              ))}
            </ul>
          )}
          {unavailableSources > 0 && <p className="mt-1">{t("chat.answer.unavailableSources", { count: unavailableSources })}</p>}
          {searchCutLine}
          {cutLine}
        </div>
      )}
      {!listed && searchCutLine}
      {!listed && cutLine}
    </div>
  );
});
