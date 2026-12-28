import { lazy, useContext, useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import { useChatStatus } from "@/api/ai-chat-status";
import { useNotes } from "@/api/notes";
import { EmptyState } from "@/components/EmptyState";
import { NarrowTopBar } from "@/components/NarrowTopBar";
import { SidebarLazyBoundary } from "@/components/sidebar/SidebarLazyBoundary";
import { Button } from "@/components/ui/button";
import { cardSurface } from "@/components/ui/card";
import { Plus } from "@/components/ui/icons";
import { useChatHolder } from "@/lib/chat-holder";
import { loadChatChunk } from "@/lib/chat-chunk";
import { useIsPhone } from "@/lib/layout-tiers";
import { PhoneBrowseContext } from "@/lib/phone-list";
import { cn } from "@/lib/utils";

const HomeAsk = lazy(() => loadChatChunk().then((m) => ({ default: m.HomeAsk })));

/** The sidebar footer's action: a top-level note in the personal space, then open it. */
function useNewPersonalNote(): { pending: boolean; create: () => void } {
  const browse = useContext(PhoneBrowseContext);
  const [pending, setPending] = useState(false);
  // State alone lets a second press in the same tick through.
  const busy = useRef(false);
  function create(): void {
    if (busy.current || browse === null) return;
    busy.current = true;
    setPending(true);
    void browse
      .createNote()
      .catch(() => undefined)
      .finally(() => {
        busy.current = false;
        setPending(false);
      });
  }
  return { pending, create };
}

/** `useNotes()` is also called inside `NoteList`; both use the `['notes']` key, so react-query dedupes the request. */
export default function HomePage() {
  const { t } = useTranslation();
  const notesQuery = useNotes();
  const hasNotes = (notesQuery.data?.length ?? 0) > 0;
  const phone = useIsPhone();
  const holder = useChatHolder();
  const status = useChatStatus(holder.userId, { refetchOnMount: false, retryOnMount: false });
  const newNote = useNewPersonalNote();
  // Chat can stop answering for a while, and its box goes with it: what was typed is there when it comes back.
  const typedRef = useRef({ userId: holder.userId, text: "" });
  if (typedRef.current.userId !== holder.userId) typedRef.current = { userId: holder.userId, text: "" };

  // Phone: the list screen covers the whole window, so this empty-state card and its top bar don't render.
  if (phone) return null;

  // Without a signed-in holder the status query never runs, so only a real user's pending query counts as loading.
  const loading = holder.userId !== null && status.data === undefined && !status.isError;

  return (
    // The sidebar shell comes from AppShellLayout; this is the main slot, styled like NotePage's content card.
    // main doesn't scroll itself (see AppShell.tsx), so `overflow-y-auto` sits on the card.
    <div className={cn(cardSurface, "min-w-0 flex-1 overflow-y-auto max-sm:rounded-none max-sm:border-0 max-sm:pb-[env(safe-area-inset-bottom)]")}>
      <NarrowTopBar />
      {loading ? null : status.data?.enabled === true && status.data.available ? (
        <SidebarLazyBoundary chunk="chat" fallback={null} errorClassName="p-6">
          <HomeAsk key={holder.userId} maxChars={status.data.questionMaxChars} newNote={newNote} typedRef={typedRef} />
        </SidebarLazyBoundary>
      ) : (
        <EmptyState
          title={hasNotes ? t("home.selectTitle") : t("home.empty")}
          description={hasNotes ? t("home.selectDescription") : t("home.emptyDescription")}
          action={
            <Button variant="brand" className="mt-2" onClick={newNote.create} disabled={newNote.pending}>
              <Plus aria-hidden="true" className="h-4 w-4" />
              {t("sidebar.newPersonalNote")}
            </Button>
          }
        />
      )}
    </div>
  );
}
