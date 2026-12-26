import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";

/**
 * Not `sidebar/select-dialogs.tsx`: that is lazy-only (`SelectLazy`) but the ⋮ menu is in the initial bundle.
 * Focus after close is the caller's (`onCloseAutoFocus`). `title` takes the raw note title; blank shows the title placeholder inside the dialog, so callers need not handle it.
 */
interface FavoriteRemoveDialogProps {
  title: string;
  open: boolean;
  pending: boolean;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus: (event: Event) => void;
}

export function FavoriteRemoveDialog({ title, open, pending, onConfirm, onOpenChange, onCloseAutoFocus }: FavoriteRemoveDialogProps) {
  const { t } = useTranslation();
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("note.favorite.removeTitle")}
      description={t("note.favorite.removeDescription", { title: title.trim() === "" ? t("note.titlePlaceholder") : title })}
      confirmLabel={t("note.favorite.removeConfirm")}
      variant="destructive"
      pending={pending}
      onConfirm={onConfirm}
      onCloseAutoFocus={onCloseAutoFocus}
    />
  );
}
