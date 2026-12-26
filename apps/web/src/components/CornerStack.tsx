import { useId, useLayoutEffect, useState, type CSSProperties, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useCommentUnreadCount } from "@/api/comments";
import { useNoteReferences } from "@/api/references";
import { Button } from "@/components/ui/button";
import { FROSTED_SURFACE } from "@/components/ui/frosted";
import { ChevronDown, ChevronUp, History, MessageSquare, MessagesSquare } from "@/components/ui/icons";
import { BookMarked } from "@/components/ui/icon-book-marked";
import { useChatPanel } from "@/lib/chat-panel-context";
import { useComments } from "@/lib/comments-context";
import { useIsPhone } from "@/lib/layout-tiers";
import { useReferences } from "@/lib/references-context";
import { cn } from "@/lib/utils";
import { useVersions } from "@/lib/versions-context";
import { tourTarget } from "@/lib/tour-targets";
import { usePanelPlacementMode } from "@/lib/panel-placement";
import { CORNER_STACK_BESIDE_PANEL } from "./versions/versions-panel-width";
import { useCornerStackExpanded } from "./corner-stack-state";

/** Nothing sits under the bubble, so hover uses a brand background instead of opacity. Last in the class string so twMerge overrides the frosted hover/press values. `hover:` applies only on hover-capable pointers (`@media (hover: hover)`), so touch is unaffected. */
const BUBBLE_HOVER =
  "cursor-pointer hover:bg-brand-soft supports-[backdrop-filter]:hover:bg-brand-soft active:bg-brand-soft-strong supports-[backdrop-filter]:active:bg-brand-soft-strong";
const BUBBLE = `h-12 w-12 rounded-full text-brand-on-soft hover:text-brand-on-soft ${FROSTED_SURFACE} ${BUBBLE_HOVER}`;
// The open panel's bubble keeps the pressed tint, also under the pointer.
const BUBBLE_PRESSED = "aria-pressed:bg-brand-soft-strong supports-[backdrop-filter]:aria-pressed:bg-brand-soft-strong";

/** None below 640, where the ⋮ menu has the entries. `count` is how many round buttons the stack shows: the toggle plus, when expanded, the bubbles. */
export function useCornerStackBubbles(): {
  versions: boolean;
  comments: boolean;
  references: boolean;
  chat: boolean;
  expanded: boolean;
  count: number;
} {
  const versions = useVersions();
  const comments = useComments();
  const references = useReferences();
  const chatPanel = useChatPanel();
  const phone = useIsPhone();
  const [expanded] = useCornerStackExpanded();
  const v = !phone && versions.enabled;
  const c = !phone && comments.enabled;
  const r = !phone && references.enabled;
  const ch = !phone && chatPanel.enabled;
  const bubbles = (v ? 1 : 0) + (c ? 1 : 0) + (r ? 1 : 0) + (ch ? 1 : 0);
  return { versions: v, comments: c, references: r, chat: ch, expanded, count: bubbles === 0 ? 0 : 1 + (expanded ? bubbles : 0) };
}

/**
 * Pinned to the scroll area bottom (zero-height anchor), not the window corner. Hidden below 640 (reads the same `useIsPhone()` as the ⋮ versions and comments items, so each width has exactly one entry). 18px above the scroll area bottom and 18px left of the scrollbar gutter (the scroll area reserves one from 640 up, `scrollbar-gutter: stable`). Does not fade on scroll.
 * Stays while a panel is open, so the bubbles also switch between the panels; from 640 to 1279 the panel floats over this corner, so the stack moves to its left.
 */
export function CornerStack({ scrollRef }: { scrollRef?: RefObject<HTMLElement | null> }) {
  const { t } = useTranslation();
  const versions = useVersions();
  const comments = useComments();
  const references = useReferences();
  const chat = useChatPanel();
  const placementMode = usePanelPlacementMode();
  const bubbles = useCornerStackBubbles();
  const [, toggle] = useCornerStackExpanded();
  const { expanded } = bubbles;
  const show = bubbles.count > 0;
  const groupId = useId();
  const unread = useCommentUnreadCount(comments.noteId, bubbles.comments).data?.count ?? 0;
  const referenceCount = useNoteReferences(references.noteId, bubbles.references).data?.references.length ?? 0;
  // The gutter width is measured because Firefox thin scrollbars are narrower than `--scrollbar-size`; falls back to it when unmeasurable (jsdom, hidden).
  const [gutter, setGutter] = useState<number | null>(null);
  useLayoutEffect(() => {
    const el = scrollRef?.current;
    if (!show || !el || typeof ResizeObserver === "undefined") return;
    const measure = () => setGutter(el.offsetWidth > 0 ? el.offsetWidth - el.clientWidth : null);
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(el);
    return () => observer.disconnect();
  }, [show, scrollRef]);

  if (!show) return null;

  const commentsLabel = t("note.menu.comments");
  const dot = !expanded && unread > 0;
  // `flex-col-reverse`: the first child is the bottom one, so the toggle is at the bottom, the comments bubble sits above the version history bubble, the references bubble above that and the chat bubble on top.
  return (
    <div data-testid="corner-anchor" className="pointer-events-none relative z-20 h-0 shrink-0">
      <div
        data-testid="corner-stack"
        className={cn(
          "pointer-events-auto absolute bottom-[18px] right-[calc(18px+var(--bubble-gutter,var(--scrollbar-size)))] flex flex-col-reverse gap-3",
          placementMode === "auto" && (versions.panelOpen || comments.panelOpen || references.panelOpen || chat.panelOpen) && CORNER_STACK_BESIDE_PANEL,
        )}
        style={gutter !== null && gutter > 0 ? ({ "--bubble-gutter": `${gutter}px` } as CSSProperties) : undefined}
      >
        <Button
          type="button"
          variant="ghost"
          size="icon"
          data-testid="corner-toggle"
          aria-label={dot ? t("note.cornerToggleUnread") : t("note.cornerToggle")}
          aria-expanded={expanded}
          aria-controls={expanded ? groupId : undefined}
          onClick={toggle}
          className={`relative ${BUBBLE}`}
        >
          {expanded ? <ChevronDown className="h-5 w-5" /> : <ChevronUp className="h-5 w-5" />}
          {dot && <span aria-hidden="true" data-testid="corner-unread-dot" className="absolute right-0.5 top-0.5 h-2.5 w-2.5 rounded-full bg-brand-deep" />}
        </Button>
        {expanded && (
          <div id={groupId} data-testid="corner-bubbles" className="flex flex-col-reverse gap-3">
            {bubbles.versions && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                data-testid="versions-bubble"
                {...tourTarget("versions")}
                aria-label={t("versions.bubble")}
                aria-pressed={versions.panelOpen}
                onClick={versions.panelOpen ? versions.close : versions.open}
                className={`${BUBBLE} ${BUBBLE_PRESSED}`}
              >
                <History aria-hidden="true" className="h-5 w-5" />
              </Button>
            )}
            {bubbles.comments && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                data-testid="comments-bubble"
                {...tourTarget("comments")}
                // The count joins the name without a translated pattern, which keeps the string out of the first bundle; the badge itself is hidden from screen readers.
                aria-label={unread > 0 ? `${commentsLabel} (${unread})` : commentsLabel}
                aria-pressed={comments.panelOpen}
                onClick={() => (comments.panelOpen ? comments.close() : comments.open())}
                className={`relative ${BUBBLE} ${BUBBLE_PRESSED}`}
              >
                <MessageSquare aria-hidden="true" className="h-5 w-5" />
                {unread > 0 && (
                  <span
                    aria-hidden="true"
                    data-testid="comments-unread"
                    className="absolute -right-0.5 -top-0.5 min-w-5 rounded-full bg-brand-deep px-1 text-center text-[11px] font-semibold leading-5 text-brand-fg"
                  >
                    {unread > 9 ? "9+" : unread}
                  </span>
                )}
              </Button>
            )}
            {bubbles.references && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                data-testid="references-bubble"
                {...tourTarget("references")}
                // The count is in the name only, like the comments bubble; it is not an unread count, so there is no dot.
                aria-label={referenceCount > 0 ? `${t("note.menu.references")} (${referenceCount})` : t("note.menu.references")}
                aria-pressed={references.panelOpen}
                onClick={() => (references.panelOpen ? references.close() : references.open())}
                className={`${BUBBLE} ${BUBBLE_PRESSED}`}
              >
                <BookMarked aria-hidden="true" className="h-5 w-5" />
              </Button>
            )}
            {bubbles.chat && (
              <Button
                type="button"
                variant="ghost"
                size="icon"
                data-testid="chat-bubble"
                aria-label={t("note.menu.chat")}
                aria-pressed={chat.panelOpen}
                onClick={() => (chat.panelOpen ? chat.close() : chat.open())}
                className={`${BUBBLE} ${BUBBLE_PRESSED}`}
              >
                <MessagesSquare aria-hidden="true" className="h-5 w-5" />
              </Button>
            )}
          </div>
        )}
      </div>
    </div>
  );
}
