import type { ReactNode, RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Dialog as DialogPrimitive } from "radix-ui";
import { managementTray, panelCloseHit } from "@/components/management/tray";
import { Button } from "@/components/ui/button";
import { cardSurface } from "@/components/ui/card";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { ChevronLeft, X } from "@/components/ui/icons";
import { SAFE_INSETS } from "@/components/ui/safe-area";
import { useIsPhone } from "@/lib/layout-tiers";
import { cn } from "@/lib/utils";

interface NoteDraftDialogProps {
  contentRef: RefObject<HTMLDivElement | null>;
  onClose: () => void;
  /** Called when the dialog has gone, instead of the focus going back to what opened it: the card may have changed meanwhile. */
  returnFocus: () => void;
  status: ReactNode;
  fields: ReactNode;
  body: ReactNode;
  footer: ReactNode;
}

/** The whole draft: a large dialog, and a full page on phones. */
export function NoteDraftDialog({ contentRef, onClose, returnFocus, status, fields, body, footer }: NoteDraftDialogProps) {
  const { t } = useTranslation();
  const phone = useIsPhone();
  const onOpenChange = (open: boolean) => {
    if (!open) onClose();
  };
  const onCloseAutoFocus = (event: Event) => {
    event.preventDefault();
    returnFocus();
  };
  const content = (
    <>
      <div className="shrink-0 border-b border-border px-4 py-3">{fields}</div>
      <div
        role="region"
        aria-label={t("chat.note.draft")}
        tabIndex={0}
        data-note-text=""
        className="min-h-0 flex-1 overflow-y-auto outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring"
      >
        <div className="mx-auto w-full max-w-2xl px-5 py-6 max-sm:py-4">{body}</div>
      </div>
      <div className="shrink-0 border-t border-border px-4 py-3">{footer}</div>
    </>
  );
  if (phone) {
    return (
      <DialogPrimitive.Root open onOpenChange={onOpenChange}>
        <DialogPrimitive.Portal>
          <DialogPrimitive.Content
            ref={contentRef}
            aria-describedby={undefined}
            onCloseAutoFocus={onCloseAutoFocus}
            className={cn("fixed inset-0 z-50 flex flex-col bg-card outline-none", SAFE_INSETS)}
          >
            <header className="flex h-14 shrink-0 items-center gap-2 border-b border-border px-3">
              <Button type="button" variant="ghost" size="icon" className="h-11 w-11" aria-label={t("chat.sheet.back")} onClick={onClose}>
                <ChevronLeft aria-hidden="true" className="h-5 w-5" />
              </Button>
              <DialogPrimitive.Title className="text-lg font-semibold">{t("chat.note.draft")}</DialogPrimitive.Title>
              {status}
            </header>
            {content}
          </DialogPrimitive.Content>
        </DialogPrimitive.Portal>
      </DialogPrimitive.Root>
    );
  }
  return (
    <Dialog open onOpenChange={onOpenChange}>
      <DialogContent ref={contentRef} size="panel" aria-describedby={undefined} onCloseAutoFocus={onCloseAutoFocus}>
        <div className={managementTray}>
          <div className={cn(cardSurface, "relative flex min-w-0 flex-1 flex-col overflow-hidden")}>
            <header className="flex h-12 shrink-0 items-center gap-2 border-b border-border pr-12 pl-4">
              <DialogTitle className="text-[15px] leading-tight font-semibold tracking-normal">{t("chat.note.draft")}</DialogTitle>
              {status}
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className={cn("absolute top-2.5 right-3 h-7 w-7", panelCloseHit)}
                aria-label={t("management.close")}
                onClick={onClose}
              >
                <X aria-hidden="true" className="h-4 w-4" />
              </Button>
            </header>
            {content}
          </div>
        </div>
      </DialogContent>
    </Dialog>
  );
}
