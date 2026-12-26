import { useMemo, type MouseEvent } from "react";
import { Link } from "react-router";
import { useNoteNavigation } from "@/lib/note-navigation-context";
import { cn } from "@/lib/utils";
import { linkNoteId, segmentChatText } from "./chat-text";

interface ChatTextProps {
  text: string;
  className?: string;
  /** Defaults to this page's origin. */
  siteOrigin?: string;
  /** When given, a plain click is handed to it instead of navigating, so the caller can navigate with its own state. */
  onNavigate?: (href: string) => void;
  /** Keyed by lower-case note id. */
  noteTitles?: ReadonlyMap<string, string>;
}

function isPlainClick(e: MouseEvent): boolean {
  return e.button === 0 && !e.metaKey && !e.ctrlKey && !e.shiftKey && !e.altKey;
}

interface ChatSegmentsProps {
  text: string;
  /** The character before `text` in the answer, when `text` is a piece of a longer one. */
  before?: string;
  siteOrigin?: string;
  onNavigate?: (href: string) => void;
  noteTitles?: ReadonlyMap<string, string>;
}

/** The text with links to notes on this site as the only elements it creates, never anything that loads a resource. */
export function ChatSegments({ text, before, siteOrigin, onNavigate, noteTitles }: ChatSegmentsProps) {
  const origin = siteOrigin ?? window.location.origin;
  const { link } = useNoteNavigation();
  const segments = useMemo(() => segmentChatText(text, origin, before), [text, origin, before]);
  return (
    <>
      {segments.map((s, i) => {
        if (s.kind === "text") return s.text;
        const title = s.bare ? noteTitles?.get(linkNoteId(s.href)) : undefined;
        const noteLink = onNavigate ? null : link({ href: s.href });
        return (
          <Link
            key={i}
            to={noteLink?.to ?? s.href}
            className="underline underline-offset-2"
            onClick={
              onNavigate
                ? (e) => {
                    if (!isPlainClick(e)) return;
                    e.preventDefault();
                    onNavigate(s.href);
                  }
                : noteLink?.onClick
            }
          >
            {/* A title's line breaks collapse, as in the list of notes read, instead of breaking the answer's line. */}
            {title === undefined ? <bdi>{s.text}</bdi> : <bdi className="whitespace-normal">{title}</bdi>}
          </Link>
        );
      })}
    </>
  );
}

/** Model output as plain text. */
export function ChatText({ text, className, siteOrigin, onNavigate, noteTitles }: ChatTextProps) {
  return (
    <div className={cn("whitespace-pre-wrap [overflow-wrap:anywhere]", className)}>
      <ChatSegments text={text} siteOrigin={siteOrigin} onNavigate={onNavigate} noteTitles={noteTitles} />
    </div>
  );
}
