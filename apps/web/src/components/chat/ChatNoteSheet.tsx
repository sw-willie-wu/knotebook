import { useState, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { Dialog as DialogPrimitive } from "radix-ui";
import { useChatStatus } from "@/api/ai-chat-status";
import { useChatHolder } from "@/lib/chat-holder";
import { chatPath } from "@/lib/chat-path";
import { Button } from "@/components/ui/button";
import { SAFE_INSETS } from "@/components/ui/safe-area";
import { toast } from "@/components/ui/toast";
import { ChatNoteList } from "./ChatNoteList";
import { plainSentenceWithValue, sentenceNoteTitle } from "./value-sentence";

const MESSAGE_CLASS = "px-3 py-2 text-sm text-muted-foreground";

/** Phones (< 640): the note's conversations as a full page, opened from the ⋮ menu. Focus returns to the element focused at open, or to `returnFocusRef` (the ⋮ trigger) when that one went away with the menu. */
export function ChatNoteSheet({
  noteId,
  noteTitle,
  onClose,
  returnFocusRef,
}: {
  noteId: string;
  noteTitle: string;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const status = useChatStatus(useChatHolder().userId, { refetchOnMount: false, retryOnMount: false });
  const [returnFocus] = useState(() => {
    const active = document.activeElement;
    return active instanceof HTMLElement && active !== document.body ? active : null;
  });

  function renderBody(): ReactNode {
    if (status.data === undefined) return <p className={MESSAGE_CLASS}>{t("app.loading")}</p>;
    // Without the note editing service the server has no other chat route, so the list would only answer 404.
    if (status.data.reason === "reading_unavailable") return <p className={MESSAGE_CLASS}>{t("chat.reason.reading_unavailable")}</p>;
    return (
      <ChatNoteList
        noteId={noteId}
        status={status.data}
        onPick={(id) => void navigate(chatPath(id))}
        onCreated={(id) => {
          // The chat page replaces the note page and this sheet with it; a toast outlives the navigation.
          toast({ title: plainSentenceWithValue(t, "chat.panel.added", "title", sentenceNoteTitle(noteTitle, t)) });
          void navigate(chatPath(id));
        }}
      />
    );
  }

  return (
    <DialogPrimitive.Root open onOpenChange={(open) => !open && onClose()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content
          data-testid="chat-sheet"
          className={`fixed inset-0 z-50 flex flex-col bg-card outline-none ${SAFE_INSETS}`}
          aria-describedby={undefined}
          onCloseAutoFocus={(event) => {
            const target = returnFocus?.isConnected ? returnFocus : returnFocusRef?.current;
            if (!target?.isConnected) return;
            event.preventDefault();
            target.focus();
          }}
        >
          <header className="flex items-center gap-2 border-b border-border px-3 py-2">
            <Button type="button" variant="ghost" size="sm" className="h-11" aria-label={t("chat.sheet.back")} onClick={onClose}>
              <span aria-hidden="true">‹</span> {t("chat.sheet.back")}
            </Button>
            <DialogPrimitive.Title className="min-w-0 flex-1 text-sm font-semibold">{t("chat.panel.related")}</DialogPrimitive.Title>
          </header>
          {renderBody()}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
