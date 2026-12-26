import "@/i18n/folder-strings";
import { useMemo, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { useNavigate } from "react-router";
import { useQueryClient } from "@tanstack/react-query";
import type { FolderDto, NoteDto } from "@knotebook/shared";
import { folderErrorMessage, useDeleteFolder, useFolders } from "@/api/folders";
import { useGroups } from "@/api/groups";
import { useNotes } from "@/api/notes";
import { useTrash } from "@/api/trash";
import { isTerminal } from "@/collab/connection";
import { leaveOpenPages, useOpenNotePages } from "@/lib/note-page-bridge";
import { showTrashedToast } from "@/lib/trash-undo";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { toast } from "@/components/ui/toast";
import { folderDeleteBody, folderDeleteFacts } from "./folder-delete";
import { indexFolders } from "./folder-index";
import { noteSpaceKey } from "./tree";

// Import only through the FolderLazy chain and tests.

const EMPTY_NOTES: NoteDto[] = [];
const EMPTY_FOLDERS: FolderDto[] = [];

export function FolderDeleteDialog({
  folder,
  open,
  onOpenChange,
  returnFocusRef,
}: {
  folder: FolderDto;
  open: boolean;
  onOpenChange: (open: boolean) => void;
  returnFocusRef?: RefObject<HTMLElement | null>;
}) {
  const { t } = useTranslation();
  const navigate = useNavigate();
  const queryClient = useQueryClient();
  const openPages = useOpenNotePages();
  // The request can outlast a view's note: once it returns, only views still showing a note of the folder may be told to leave.
  const openPagesRef = useRef(openPages);
  openPagesRef.current = openPages;
  const notesQuery = useNotes();
  const groupsQuery = useGroups();
  const foldersQuery = useFolders();
  const trashQuery = useTrash();
  const deleteFolder = useDeleteFolder();
  const [busy, setBusy] = useState(false);

  const facts = useMemo(() => {
    const groupIds = new Set((groupsQuery.data ?? []).map((group) => group.id));
    return folderDeleteFacts(indexFolders(foldersQuery.data ?? EMPTY_FOLDERS), folder, notesQuery.data ?? EMPTY_NOTES, (note) =>
      noteSpaceKey(note, groupIds),
    );
  }, [groupsQuery.data, foldersQuery.data, folder, notesQuery.data]);
  const body = folderDeleteBody(facts, trashQuery.data?.retentionDays, t);

  async function handleConfirm(): Promise<void> {
    if (busy) return;
    setBusy(true);
    const count = facts.liveNotes.length;
    // Removing a shared folder skips the trash and deletes no notes: the open notes stay usable, no navigation.
    const leaving = facts.shared ? [] : openPages.filter((page) => facts.liveNotes.some((note) => note.id === page.noteId));
    for (const page of leaving) page.leavingRef.current = true;
    const goHome = () => void navigate("/", { replace: true });
    const stillLeaving = () =>
      openPagesRef.current.filter((page) => leaving.some((gone) => gone.side === page.side && gone.noteId === page.noteId));
    try {
      const result = await deleteFolder.mutateAsync(folder.id);
      if (facts.shared) {
        toast({ title: count > 0 ? t("folderDialogs.removed", { count }) : t("folderDialogs.removedEmpty") });
      } else if (result.trashedNoteIds.length > 0) {
        showTrashedToast({
          notes: [],
          undoIds: result.trashedNoteIds,
          title: t("folderDialogs.deleted", { count: result.trashedNoteIds.length }),
          reopen: false,
          reopenId: leaving[0]?.noteId ?? null,
          queryClient,
          navigate,
          t,
        });
      } else {
        toast({ title: t("folderDialogs.deletedEmpty") });
      }
      leaveOpenPages(openPagesRef.current, stillLeaving(), goHome);
    } catch (err) {
      const terminal = stillLeaving().filter((page) => isTerminal(page.state));
      for (const page of leaving) if (!terminal.some((gone) => gone.side === page.side)) page.leavingRef.current = false;
      leaveOpenPages(openPagesRef.current, terminal, goHome);
      toast({ title: folderErrorMessage(t, err), variant: "destructive" });
    } finally {
      setBusy(false);
      onOpenChange(false);
    }
  }

  const title = facts.shared ? t("folderDialogs.removeTitle", { name: folder.name }) : t("folderDialogs.deleteTitle", { name: folder.name });

  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={title}
      description={body}
      confirmLabel={facts.shared ? t("folderDialogs.remove") : t("folderDialogs.delete")}
      variant="destructive"
      pending={busy}
      dismissOnOutside={false}
      onConfirm={() => void handleConfirm()}
      onCloseAutoFocus={(event) => {
        const target = returnFocusRef?.current;
        if (!target?.isConnected) return;
        event.preventDefault();
        target.focus();
      }}
    />
  );
}
