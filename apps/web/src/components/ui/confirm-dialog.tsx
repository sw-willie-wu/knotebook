import type { ReactNode, Ref } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "./button";
import { Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle, DialogTrigger } from "./dialog";

interface ConfirmDialogProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: ReactNode;
  description?: ReactNode;
  children?: ReactNode;
  confirmLabel: string;
  cancelLabel?: string;
  variant?: "brandDeep" | "destructive" | "outline";
  /** Opener rendered inside the root so focus returns to it on close. */
  trigger?: ReactNode;
  /** Extra buttons between Cancel and the confirm button. */
  extraActions?: ReactNode;
  /** Disables both buttons and ignores Esc, outside click and ✕. */
  pending?: boolean;
  /** Disables only the confirm button; closing stays possible. */
  confirmDisabled?: boolean;
  /** Form-like bodies pass false so a stray click doesn't dismiss. */
  dismissOnOutside?: boolean;
  onConfirm: () => void;
  onCloseAutoFocus?: (event: Event) => void;
  contentRef?: Ref<HTMLDivElement>;
}

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  children,
  confirmLabel,
  cancelLabel,
  variant = "brandDeep",
  pending = false,
  confirmDisabled = false,
  dismissOnOutside = true,
  onConfirm,
  onCloseAutoFocus,
  contentRef,
  trigger,
  extraActions,
}: ConfirmDialogProps) {
  const { t } = useTranslation();
  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next && pending) return;
        onOpenChange(next);
      }}
    >
      {trigger !== undefined && <DialogTrigger asChild>{trigger}</DialogTrigger>}
      <DialogContent
        ref={contentRef}
        dismissOnOutside={dismissOnOutside}
        closeDisabled={pending}
        onCloseAutoFocus={onCloseAutoFocus}
        // Body controls (checkboxes, selects) would otherwise take the first-tabbable default; confirm dialogs start on the safe button.
        onOpenAutoFocus={(event) => {
          const target = event.currentTarget instanceof HTMLElement ? event.currentTarget.querySelector<HTMLElement>("[data-kb-autofocus]") : null;
          if (!target) return;
          event.preventDefault();
          target.focus();
        }}
      >
        <DialogHeader className="text-left">
          <DialogTitle>{title}</DialogTitle>
          {description !== undefined && <DialogDescription>{description}</DialogDescription>}
        </DialogHeader>
        {children}
        {/* One stacking rule for every width: Cancel first on a row, confirm on top of the stack on a phone. */}
        <DialogFooter className="gap-2 sm:space-x-0">
          <DialogClose asChild>
            <Button type="button" variant="outline" data-kb-autofocus="" disabled={pending}>
              {cancelLabel ?? t("home.cancel")}
            </Button>
          </DialogClose>
          {extraActions}
          <Button type="button" variant={variant} disabled={pending || confirmDisabled} onClick={onConfirm}>
            {confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
