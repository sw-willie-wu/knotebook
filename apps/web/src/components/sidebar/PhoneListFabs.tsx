import { lazy } from "react";
import { useTranslation } from "react-i18next";
import { PhoneAskBar } from "@/components/home/PhoneAskBar";
import { Button } from "@/components/ui/button";
import { FROSTED_SURFACE } from "@/components/ui/frosted";
import { PenLine, Search } from "@/components/ui/icons";
import { SidebarLazyBoundary } from "@/components/sidebar/SidebarLazyBoundary";
import { loadChatChunk } from "@/lib/chat-chunk";
import { useChatHolder } from "@/lib/chat-holder";
import { useSidebarTabState } from "@/lib/sidebar-tab";
import { tourTarget } from "@/lib/tour-targets";
import { isKeyboardOpen, useKeyboardInset } from "@/lib/visual-viewport";

interface PhoneListFabsProps {
  onSearch: () => void;
  showNewNote: boolean;
  onCreateNote: () => void;
  newNotePending: boolean;
  /** False on a note page: the ask bar belongs to the list, and the sidebar's remembered tab isn't what the screen shows there. */
  showNewConversation?: boolean;
}

/** Bottom height taken by the FABs: 1rem + `h-14` above the safe area; change together with the two buttons' classes below. */
export const PHONE_FAB_FOOTPRINT_PX = 72;

const FROSTED = `z-10 h-14 w-14 rounded-full ${FROSTED_SURFACE}`;

const ChatNewConversationFab = lazy(() => loadChatChunk().then((m) => ({ default: m.ChatNewConversationFab })));

export function PhoneListFabs({ onSearch, showNewNote, onCreateNote, newNotePending, showNewConversation = true }: PhoneListFabsProps) {
  const { t } = useTranslation();
  const inset = useKeyboardInset();
  const chatTab = useSidebarTabState().tab === "chat";
  const chatUser = useChatHolder().userId;
  const keyboard = isKeyboardOpen(inset);
  const search = keyboard ? null : (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      data-phone-fab="search"
      {...tourTarget("phoneSearch")}
      aria-label={t("sidebar.searchLabel")}
      onClick={onSearch}
      className={`fixed bottom-[calc(1rem+env(safe-area-inset-bottom))] left-[calc(1rem+env(safe-area-inset-left))] text-foreground hover:text-foreground ${FROSTED}`}
    >
      <Search aria-hidden="true" className="h-5 w-5" />
    </Button>
  );
  const fabs = keyboard ? null : (
    <>
      {showNewNote && (
        <Button
          type="button"
          variant="ghost"
          size="icon"
          data-phone-fab="new-note"
          {...tourTarget("phoneNewNote")}
          aria-label={t("home.newNote")}
          onClick={onCreateNote}
          disabled={newNotePending}
          className={`fixed bottom-[calc(1rem+env(safe-area-inset-bottom))] right-[calc(1rem+env(safe-area-inset-right))] text-brand-on-soft hover:text-brand-on-soft ${FROSTED}`}
        >
          <PenLine aria-hidden="true" className="h-[22px] w-[22px]" />
        </Button>
      )}
      {/* On chunk failure the chat tab's panel (same chunk) shows the error and retry, so this one is hidden. */}
      {showNewConversation && chatTab && !showNewNote && (
        <SidebarLazyBoundary chunk="chat" fallback={null} errorClassName="hidden">
          <ChatNewConversationFab />
        </SidebarLazyBoundary>
      )}
    </>
  );
  return (
    <div data-phone-list-fabs="">
      {/* Outside the keyboard check: the question box rides on the keyboard. It reads the chat status, which needs a signed-in holder. */}
      <PhoneAskBar on={showNewNote && showNewConversation && chatUser !== null} search={search}>
        {fabs}
      </PhoneAskBar>
    </div>
  );
}
