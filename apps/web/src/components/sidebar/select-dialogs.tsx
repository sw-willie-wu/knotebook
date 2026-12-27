import "@/i18n/select-strings";
import "@/i18n/share-strings";
import type { ComponentProps, Ref } from "react";
import { useTranslation } from "react-i18next";
import { Checkbox } from "@/components/ui/checkbox";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import type { DestTarget } from "./destination-level";

/**
 * Copy confirms first too, since it creates an extra copy. The plural move confirm is generic: it doesn't pre-look up each note's shares and public links.
 * While `progress` is non-null the dialog stays open until the batch ends; the caller sets `open` false at the end.
 * Import only through the SelectLazy chain and tests.
 */

export type SelectProgress = { done: number; total: number } | null;

interface ConfirmProps {
  count: number;
  open: boolean;
  progress: SelectProgress;
  onConfirm: () => void;
  onOpenChange: (open: boolean) => void;
  onCloseAutoFocus?: (event: Event) => void;
  contentRef?: Ref<HTMLDivElement>;
}

function ProgressNote({ progress }: { progress: SelectProgress }) {
  const { t } = useTranslation();
  if (progress === null) return null;
  return (
    <p role="status" className="text-sm text-muted-foreground">
      {t("select.progress", progress)}
    </p>
  );
}

function SelectConfirm({
  progress,
  children,
  onConfirm,
  onOpenChange,
  ...rest
}: Omit<ComponentProps<typeof ConfirmDialog>, "cancelLabel" | "pending" | "dismissOnOutside" | "onConfirm" | "onOpenChange"> &
  Pick<ConfirmProps, "progress" | "onConfirm" | "onOpenChange">) {
  const { t } = useTranslation();
  return (
    <ConfirmDialog
      {...rest}
      onConfirm={onConfirm}
      onOpenChange={onOpenChange}
      pending={progress !== null}
      dismissOnOutside={false}
      cancelLabel={t("share.move.cancel")}
    >
      {children}
      <ProgressNote progress={progress} />
    </ConfirmDialog>
  );
}

export function MoveConfirmDialog({
  count,
  groupName,
  keepHistory,
  onKeepHistoryChange,
  ...rest
}: ConfirmProps & { groupName: string; keepHistory: boolean; onKeepHistoryChange: (keep: boolean) => void }) {
  const { t } = useTranslation();
  return (
    <SelectConfirm
      {...rest}
      title={t("share.move.moveSubmit")}
      description={t("select.moveLead", { count, group: groupName })}
      confirmLabel={t("share.move.moveSubmit")}
      variant="destructive"
    >
      <ul className="list-disc space-y-1 pl-5 text-sm">
        <li>{t("select.moveRemovesShares")}</li>
        <li>{t("select.moveClosesPublicLinks")}</li>
        <li>{t("select.moveUrlChange")}</li>
        <li>{t("select.moveSpaceFiles")}</li>
        <li>{t("select.moveOwnership")}</li>
        <li>{keepHistory ? t("select.moveKeepVersionsHint") : t("select.moveClearsVersions")}</li>
      </ul>
      <div className="flex items-center gap-2">
        <Checkbox
          id="select-move-keep-versions"
          checked={keepHistory}
          disabled={rest.progress !== null}
          onCheckedChange={(value) => onKeepHistoryChange(value === true)}
        />
        <label htmlFor="select-move-keep-versions" className="cursor-pointer text-sm">
          {t("select.moveKeepVersions")}
        </label>
      </div>
    </SelectConfirm>
  );
}

function copyCopy(t: (key: string, options?: Record<string, unknown>) => string, count: number, target: DestTarget, pathLabel: string) {
  if (target.kind === "makeCopy") return { label: t("share.move.copyHereSubmit"), lead: t("select.copyLeadMakeCopy", { count }) };
  if (target.space.kind === "group") return { label: t("share.move.copySubmit"), lead: t("select.copyLead", { count, group: pathLabel }) };
  const lead = target.folder === null ? t("select.copyLeadPersonal", { count }) : t("select.copyLead", { count, group: pathLabel });
  return { label: t("share.move.copyPersonalSubmit"), lead };
}

export function CopyConfirmDialog({ count, target, pathLabel, ...rest }: ConfirmProps & { target: DestTarget; pathLabel: string }) {
  const { t } = useTranslation();
  const { label, lead } = copyCopy(t, count, target, pathLabel);
  return (
    <SelectConfirm {...rest} title={label} description={lead} confirmLabel={label} variant="outline" />
  );
}

/** Batch unfavorite confirm (no undo, hence confirm first); the count is a snapshot the caller takes when it opens the dialog. */
export function UnfavoriteConfirmDialog({ count, ...rest }: ConfirmProps) {
  const { t } = useTranslation();
  return (
    <SelectConfirm
      {...rest}
      title={t("select.unfavoriteTitle", { count })}
      description={t("select.unfavoriteDescription")}
      confirmLabel={t("note.favorite.removeConfirm")}
      variant="destructive"
    />
  );
}

/** On the shared tab this is "remove": folders are only the user's own categories and notes go back to top level. */
export function DeleteFoldersConfirmDialog({
  folderCount,
  noteCount,
  alsoNotes,
  shared,
  ...rest
}: Omit<ConfirmProps, "count"> & { folderCount: number; noteCount: number; alsoNotes: number; shared: boolean }) {
  const { t } = useTranslation();
  if (shared) {
    return (
      <SelectConfirm
        {...rest}
        title={t("select.removeFoldersTitle", { count: folderCount })}
        description={t("select.removeFoldersBody")}
        confirmLabel={t("select.removeConfirm")}
        variant="destructive"
      />
    );
  }
  return (
    <SelectConfirm
      {...rest}
      title={t("select.deleteFoldersTitle", { count: folderCount })}
      // The extra sentence is in DialogDescription too (read with the body on open); the space between keeps the accessible description from fusing, while visually it starts a new line.
      description={
        <>
          <span>{t("select.deleteFoldersBody", { count: noteCount })}</span>
          {alsoNotes > 0 && (
            <>
              {" "}
              <span className="mt-2 block">{t("select.deleteFoldersAlsoNotes", { count: alsoNotes })}</span>
            </>
          )}
        </>
      }
      confirmLabel={t("select.deleteConfirm")}
      variant="destructive"
    />
  );
}
