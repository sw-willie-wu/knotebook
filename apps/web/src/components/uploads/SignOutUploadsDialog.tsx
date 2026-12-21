import "@/i18n/upload-list-strings";
import { useState } from "react";
import { useTranslation } from "react-i18next";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";

export interface SignOutUploadsDialogProps {
  /** Must not reject: it reports its own failure. */
  onConfirm: () => Promise<void>;
  onCancel: () => void;
  onCloseAutoFocus: (event: Event) => void;
}

export function SignOutUploadsDialog({ onConfirm, onCancel, onCloseAutoFocus }: SignOutUploadsDialogProps) {
  const { t } = useTranslation();
  const [pending, setPending] = useState(false);
  return (
    <ConfirmDialog
      open
      onOpenChange={(next) => {
        if (!next) onCancel();
      }}
      title={t("uploadList.signOutTitle")}
      description={t("uploadList.signOutDescription")}
      confirmLabel={t("userMenu.logout")}
      variant="destructive"
      pending={pending}
      onConfirm={() => {
        setPending(true);
        void onConfirm().finally(() => setPending(false));
      }}
      onCloseAutoFocus={onCloseAutoFocus}
    />
  );
}
