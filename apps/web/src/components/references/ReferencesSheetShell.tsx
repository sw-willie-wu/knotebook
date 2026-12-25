import "@/i18n/references-strings";
import { useState, type ReactNode, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Dialog as DialogPrimitive } from "radix-ui";
import { Button } from "@/components/ui/button";
import { SAFE_INSETS } from "@/components/ui/safe-area";
import { useReferences } from "@/lib/references-context";

/** Phones (< 640): the references as a full page, opened from the ⋮ menu. Focus returns to the element focused at open, or to `returnFocusRef` (the ⋮ trigger) when that one went away with the menu. */
export function ReferencesSheetShell({
  returnFocusRef,
  subtitle,
  headerActions,
  children,
}: {
  returnFocusRef?: RefObject<HTMLElement | null>;
  subtitle: string;
  headerActions?: ReactNode;
  children: ReactNode;
}) {
  const { t } = useTranslation();
  const { close } = useReferences();
  const [returnFocus] = useState(() => {
    const active = document.activeElement;
    return active instanceof HTMLElement && active !== document.body ? active : null;
  });

  return (
    <DialogPrimitive.Root open onOpenChange={(open) => !open && close()}>
      <DialogPrimitive.Portal>
        <DialogPrimitive.Content
          data-testid="references-sheet"
          className={`fixed inset-0 z-50 flex flex-col bg-card outline-none ${SAFE_INSETS}`}
          aria-describedby={undefined}
          // Same rule as the comments sheet: Esc while a link is typed would throw it away with the sheet. The whole form counts, so leaving
          // the empty title field doesn't lose the address typed above it.
          onEscapeKeyDown={(event) => {
            const active = document.activeElement;
            const form = active instanceof HTMLInputElement || active instanceof HTMLButtonElement ? active.form : null;
            if (form !== null && [...form.querySelectorAll("input")].some((input) => input.value !== "")) event.preventDefault();
          }}
          onCloseAutoFocus={(event) => {
            const target = returnFocus?.isConnected ? returnFocus : returnFocusRef?.current;
            if (!target?.isConnected) return;
            event.preventDefault();
            target.focus();
          }}
        >
          <header className="flex items-center gap-2 border-b border-border px-3 py-2">
            <Button type="button" variant="ghost" size="sm" className="h-11" aria-label={t("references.back")} onClick={close}>
              <span aria-hidden="true">‹</span> {t("references.back")}
            </Button>
            <DialogPrimitive.Title className="min-w-0 flex-1 text-sm font-semibold">{t("references.title")}</DialogPrimitive.Title>
            {headerActions}
          </header>
          <p className="px-3 pt-2 text-[11px] leading-snug text-muted-foreground">{subtitle}</p>
          {children}
        </DialogPrimitive.Content>
      </DialogPrimitive.Portal>
    </DialogPrimitive.Root>
  );
}
