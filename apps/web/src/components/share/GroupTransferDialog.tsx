import { useState, type RefObject } from "react";
import "@/i18n/note-page-strings";
import "@/i18n/share-strings";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import { canonicalNotePath, type NoteDto, type NoteTransferResultDto } from "@knotebook/shared";
import { folderErrorMessage, invalidateFolderRelated, isFolderNotFound } from "@/api/folders";
import { useConfirmNoteStillPersonal, useCopyNote, useMoveNoteToGroup } from "@/api/note-move";
import { usePublicLink } from "@/api/public-link";
import { useReferenceCopy } from "@/api/reference-copy";
import { useShares } from "@/api/shares";
import { Checkbox } from "@/components/ui/checkbox";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { toast } from "@/components/ui/toast";
import { referenceCopyDone, type ReferenceCopyTarget } from "@/lib/reference-copy-text";
import type { GroupTransferPick, TransferTarget } from "./GroupTransfer";
import { ReferenceCopyOption } from "./ReferenceCopyOption";

/**
 * Split from `GroupTransfer.tsx`: the menu items render synchronously in the open menu, while this is needed only
 * after a destination is picked, so `NoteMenu` can lazy-load it (initial bundle size).
 */

/**
 * - MoveDialog's submit stays disabled until both shares and public-link queries succeed (partial data
 *   under-reports who loses access). Only MoveDialog issues them: copy doesn't need them, and on group/shared notes they 403-retry.
 * - Before submitting, `useConfirmNoteStillPersonal` re-reads the note; if it is no longer a personal note I can move,
 *   nothing is sent and a `changedElsewhere` toast shows. That hook returns a new function every render: call it only
 *   in the submit handler, never in effect deps.
 * - On a successful move the hook writes shares/public-link before `['note', id]` (ordering contract in
 *   `api/note-move.ts`); the page then reads only the response's `role`/`permissions` and doesn't assume it can
 *   still edit.
 * - Failures toast (`folderErrorMessage`, with `max`) and close: the menu is already closed, so there is nowhere for
 *   inline errors. While submitting (including the pre-submit check) the buttons are disabled and the dialog can't
 *   close, so a resubmit can't make a second copy.
 * - Focus returns to `returnFocusRef`: Radix restores focus via `DialogTrigger`, which isn't used here, so it would fall to body.
 */
function focusReturn(ref?: RefObject<HTMLElement | null>) {
  return (event: Event) => {
    event.preventDefault();
    ref?.current?.focus();
  };
}

interface TransferDialogProps {
  note: NoteDto;
  target: TransferTarget;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}

function MoveDialog({ note, target, onClose, returnFocusRef }: TransferDialogProps) {
  const group = target.type === "group" ? target.group : null;
  const folder = target.type === "group" ? target.folder : undefined;
  const destination = folder?.path ?? group?.name ?? "";
  const { t, i18n } = useTranslation();
  const sharesQuery = useShares(note.id);
  const linkQuery = usePublicLink(note.id);
  const move = useMoveNoteToGroup(note.id);
  const confirmStillPersonal = useConfirmNoteStillPersonal(note.id);
  const [submitting, setSubmitting] = useState(false);
  const [keepHistory, setKeepHistory] = useState(false);
  const references = useReferenceCopy({ noteIds: [note.id], action: "move", groupId: group?.id ?? null, enabled: group !== null });

  const busy = submitting || move.isPending;
  const dataKnown = sharesQuery.isSuccess && linkQuery.isSuccess;
  const shares = sharesQuery.data ?? [];
  const token = linkQuery.data?.token ?? null;
  const names = new Intl.ListFormat(i18n.language, { style: "long", type: "conjunction" }).format(
    shares.map((share) => share.displayName),
  );

  async function submit(): Promise<void> {
    setSubmitting(true);
    try {
      if (!(await confirmStillPersonal())) {
        toast({ title: t("share.move.changedElsewhere") });
        return;
      }
      if (group === null) return;
      const { referenceCopies } = await move.mutateAsync({
        groupId: group.id,
        folderId: folder?.id,
        keepHistory,
        copyReferences: references.send,
      });
      toast({
        title: t("share.move.movedToGroup", { group: destination }),
        description: referenceCopies && referenceCopyDone(t, "group", [referenceCopies]),
      });
    } catch (err) {
      toast({ title: folderErrorMessage(t, err), variant: "destructive" });
    } finally {
      setSubmitting(false);
      onClose();
    }
  }

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={t("share.move.moveSubmit")}
      description={t("share.move.moveLead", { group: destination })}
      cancelLabel={t("share.move.cancel")}
      confirmLabel={t("share.move.moveSubmit")}
      variant="destructive"
      pending={busy}
      confirmDisabled={!dataKnown || references.confirmDisabled}
      dismissOnOutside={false}
      onConfirm={() => void submit()}
      onCloseAutoFocus={focusReturn(returnFocusRef)}
    >
      <ul className="list-disc space-y-1 pl-5 text-sm">
        {shares.length > 0 && <li>{t("share.move.moveRemovesPeople", { count: shares.length, names })}</li>}
        {token && <li>{t("share.move.moveClosesPublicLink")}</li>}
        <li>{t("share.move.moveUrlChange")}</li>
        <li>{t("share.move.moveSpaceFiles")}</li>
        <li>{t("share.move.moveOwnership")}</li>
        <li>{keepHistory ? t("share.move.keepVersionsHint") : t("share.move.moveClearsVersions")}</li>
      </ul>
      <ReferenceCopyOption copy={references} target="group" noteCount={1} disabled={busy} />
      <div className="flex items-center gap-2">
        <Checkbox id="move-keep-versions" checked={keepHistory} disabled={busy} onCheckedChange={(value) => setKeepHistory(value === true)} />
        <label htmlFor="move-keep-versions" className="cursor-pointer text-sm">
          {t("share.move.keepVersions")}
        </label>
      </div>
    </ConfirmDialog>
  );
}

type CopyInput = { groupId?: string; folderId?: string };

/**
 * Top level never sends `folderId`. Duplicate lands in the source's folder; `fallback` (only for duplicate/inPlace
 * of a note in a folder) is the retry body without `folderId`.
 * A shared note copied to my notes omits its own placement: `note.folderId` is the caller's view.
 */
function copyRequest(note: NoteDto, target: TransferTarget): { input: CopyInput; fallback: CopyInput | null } {
  const groupPart: CopyInput = target.type === "group" || target.type === "inPlace" ? { groupId: target.group.id } : {};
  if (target.type === "duplicate" || target.type === "inPlace") {
    if (note.folderId === null) return { input: groupPart, fallback: null };
    return { input: { ...groupPart, folderId: note.folderId }, fallback: groupPart };
  }
  return { input: target.folder === undefined ? groupPart : { ...groupPart, folderId: target.folder.id }, fallback: null };
}

function CopyDialog({ note, target, onClose, returnFocusRef }: TransferDialogProps) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const copy = useCopyNote(note.id);
  const [submitting, setSubmitting] = useState(false);
  const library: ReferenceCopyTarget | null = target.type === "group" || target.type === "personal" ? target.type : null;
  const references = useReferenceCopy({
    noteIds: [note.id],
    action: "copy",
    groupId: target.type === "group" ? target.group.id : null,
    enabled: library !== null,
  });
  const busy = submitting || copy.isPending;
  const submitLabel =
    target.type === "group"
      ? t("share.move.copySubmit")
      : target.type === "personal"
        ? t("share.move.copyPersonalSubmit")
        : t("share.move.copyHereSubmit");
  const lead =
    target.type === "group"
      ? t("share.move.copyLead", { group: target.folder?.path ?? target.group.name })
      : target.type === "inPlace"
        ? t("share.move.copyLeadInPlace", { group: target.group.name })
        : target.type === "personal" && target.folder !== undefined
          ? t("share.move.copyLead", { group: target.folder.path })
          : t("share.move.copyLeadPersonal");
  const copiedTitle =
    target.type === "group" || target.type === "inPlace"
      ? t("share.move.copiedToGroup", { group: target.group.name })
      : t("share.move.copiedToPersonal");

  async function submit(): Promise<void> {
    setSubmitting(true);
    const request = copyRequest(note, target);
    try {
      let created: NoteTransferResultDto;
      let atTopLevel = false;
      try {
        created = await copy.mutateAsync({ ...request.input, copyReferences: references.send });
      } catch (err) {
        // Only a stale cached folderId (duplicate) retries at top level; an explicitly picked folder rethrows.
        if (request.fallback === null || !isFolderNotFound(err)) throw err;
        invalidateFolderRelated(queryClient);
        created = await copy.mutateAsync(request.fallback);
        atTopLevel = true;
      }
      toast({
        title: atTopLevel ? t("share.move.copiedAtTopLevel") : copiedTitle,
        description:
          library !== null && created.referenceCopies ? referenceCopyDone(t, library, [created.referenceCopies]) : undefined,
        action: {
          label: t("share.move.openCopy"),
          altText: t("share.move.openCopyAlt"),
          onClick: () => void navigate(canonicalNotePath(created)),
        },
      });
    } catch (err) {
      if (isFolderNotFound(err)) invalidateFolderRelated(queryClient);
      toast({ title: folderErrorMessage(t, err), variant: "destructive" });
    } finally {
      setSubmitting(false);
      onClose();
    }
  }

  return (
    <ConfirmDialog
      open
      onOpenChange={(open) => !open && onClose()}
      title={submitLabel}
      description={lead}
      cancelLabel={t("share.move.cancel")}
      confirmLabel={submitLabel}
      variant="outline"
      pending={busy}
      confirmDisabled={references.confirmDisabled}
      dismissOnOutside={false}
      onConfirm={() => void submit()}
      onCloseAutoFocus={focusReturn(returnFocusRef)}
    >
      {library !== null && <ReferenceCopyOption copy={references} target={library} noteCount={1} disabled={busy} />}
    </ConfirmDialog>
  );
}

export function GroupTransferDialog({
  note,
  pick,
  onClose,
  returnFocusRef,
}: {
  note: NoteDto;
  pick: GroupTransferPick;
  onClose: () => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const Body = pick.kind === "move" ? MoveDialog : CopyDialog;
  return <Body note={note} target={pick.target} onClose={onClose} returnFocusRef={returnFocusRef} />;
}
