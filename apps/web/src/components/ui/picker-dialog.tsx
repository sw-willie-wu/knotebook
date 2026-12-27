import type { ReactNode } from "react";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";

/** `busy`: an action is in flight, so closing is ignored until it settles. */
export function PickerDialog({
  title,
  query,
  onQuery,
  searchLabel,
  searchMaxLength,
  busy = false,
  onClose,
  onCloseAutoFocus,
  toolbar,
  footer,
  children,
}: {
  title: string;
  query: string;
  onQuery: (q: string) => void;
  searchLabel: string;
  searchMaxLength?: number;
  busy?: boolean;
  onClose: () => void;
  onCloseAutoFocus?: (event: Event) => void;
  toolbar?: ReactNode;
  footer: ReactNode;
  children: ReactNode;
}) {
  return (
    <Dialog open onOpenChange={(open) => !open && !busy && onClose()}>
      <DialogContent dismissOnOutside={false} closeDisabled={busy} onCloseAutoFocus={onCloseAutoFocus}>
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
          <DialogDescription className="sr-only">{title}</DialogDescription>
        </DialogHeader>
        {toolbar}
        <Input type="search" autoFocus value={query} onChange={(e) => onQuery(e.target.value)} placeholder={searchLabel} aria-label={searchLabel} maxLength={searchMaxLength} />
        {children}
        <DialogFooter className="gap-2 sm:gap-0">{footer}</DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
