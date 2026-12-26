import { lazy, useRef, useState, type ReactNode } from "react";
import { flushSync } from "react-dom";
import { useTranslation } from "react-i18next";
import { useLocation } from "react-router";
import { useChatStatus } from "@/api/ai-chat-status";
import { SidebarLazyBoundary } from "@/components/sidebar/SidebarLazyBoundary";
import { FROSTED_SURFACE } from "@/components/ui/frosted";
import { MessagesSquare } from "@/components/ui/icons";
import { loadChatChunk } from "@/lib/chat-chunk";
import { useChatHolder } from "@/lib/chat-holder";
import { isPageRoutePath } from "@/lib/phone-list";

let failed = false;
// Mounted as soon as the bar shows, which loads the chunk before the first tap in most cases.
const PhoneAsk = lazy(() =>
  loadChatChunk().then(
    (m) => ({ default: m.PhoneAsk }),
    (err: unknown) => {
      failed = true;
      throw err;
    },
  ),
);

/**
 * `search` and `children` are the floating buttons, hidden while the question box is up, on either side of the bar so the
 * focus order follows the screen. They keep one place in the tree whatever `on` and the chat status are, so neither arriving
 * remounts them under a tap. `on` needs a signed-in chat holder.
 */
export function PhoneAskBar({ on, search, children }: { on: boolean; search: ReactNode; children: ReactNode }) {
  const [raised, setRaised] = useState<boolean>();
  return (
    <>
      {!raised && search}
      {on && <Bar raised={raised} onRaisedChange={setRaised} />}
      {!raised && children}
    </>
  );
}

/** Until the chunk's box has mounted (and drawn its own pill), this pill stands in for it. */
function Bar({ raised, onRaisedChange }: { raised?: boolean; onRaisedChange(raised?: boolean): void }) {
  const { t } = useTranslation();
  const userId = useChatHolder().userId;
  const status = useChatStatus(userId, { refetchOnMount: false, retryOnMount: false }).data;
  const onList = !isPageRoutePath(useLocation().pathname);
  // On phones the list stays mounted, hidden, behind a page: the chat code waits until the list has been on screen.
  const [shown, setShown] = useState(onList);
  if (onList && !shown) setShown(true);
  const [handing, setHanding] = useState(false);
  const handoffRef = useRef<HTMLTextAreaElement>(null);
  const pillRef = useRef<HTMLButtonElement>(null);
  if (!shown || !status?.enabled || !status.available) return null;

  return (
      <div className="fixed bottom-[calc(1rem+env(safe-area-inset-bottom))] left-20 right-20 z-10 flex flex-col gap-2">
        {/* Before the box: when both mount in one commit, this ref is set by the time the box's layout effects look for it. */}
        {handing && (
          <textarea
            ref={handoffRef}
            autoFocus
            aria-label={t("composer.placeholder")}
            onBlur={() => setHanding(false)}
            className="absolute h-px w-px text-base opacity-0"
          />
        )}
        <SidebarLazyBoundary chunk="chat" fallback={null} errorClassName="rounded-xl bg-card p-3 shadow-md">
          <PhoneAsk key={userId ?? ""} maxChars={status.questionMaxChars} handoffRef={handoffRef} onRaisedChange={onRaisedChange} />
        </SidebarLazyBoundary>
        {raised === undefined && (
          <button
            ref={pillRef}
            type="button"
            onClick={() => {
              // After a failed load the inline error and Retry are shown instead.
              if (failed) return;
              // A phone opens its keyboard only for a focus given inside the tap: this field holds it until the box takes it over.
              flushSync(() => setHanding(true));
              loadChatChunk().catch(() => pillRef.current?.focus());
            }}
            className={`flex h-14 items-center gap-2 rounded-full px-4 text-[15px] text-muted-foreground ${FROSTED_SURFACE}`}
          >
            <MessagesSquare className="h-[18px] w-[18px] shrink-0 text-brand-on-soft" />
            {t("composer.placeholder")}
          </button>
        )}
      </div>
  );
}
