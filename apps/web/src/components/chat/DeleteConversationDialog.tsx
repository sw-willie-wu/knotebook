import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";

export function DeleteConversationDialog({
  open,
  pending,
  onConfirm,
  onOpenChange,
  onCloseAutoFocus,
}: {
  open: boolean;
  pending: boolean;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
}) {
  const { t } = useTranslation();
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={t("chat.delete.title")}
      description={t("chat.delete.body")}
      confirmLabel={t("chat.delete.confirm")}
      variant="destructive"
      confirmDisabled={pending}
      onConfirm={onConfirm}
      onCloseAutoFocus={onCloseAutoFocus}
    />
  );
}
