import { useTranslation } from "react-i18next";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import "@/i18n/references-strings";
import { AddLinkForm } from "./AddLinkForm";
import type { ReferencesOwner } from "./owner";

export function AddLinkDialog({ owner, onClose }: { owner: Pick<ReferencesOwner, "useAddLink">; onClose: () => void }) {
  const { t } = useTranslation();
  // The form gets this same mutation so the dialog can refuse to close while the add runs: closing would drop its result and its error.
  const add = owner.useAddLink();
  return (
    <Dialog open onOpenChange={(open) => !open && !add.isPending && onClose()}>
      <DialogContent dismissOnOutside={false} closeDisabled={add.isPending}>
        <DialogHeader>
          <DialogTitle>{t("references.addLink")}</DialogTitle>
          <DialogDescription className="sr-only">{t("references.addLinkForm.help")}</DialogDescription>
        </DialogHeader>
        <AddLinkForm owner={{ useAddLink: () => add }} onClose={onClose} variant="dialog" />
      </DialogContent>
    </Dialog>
  );
}
