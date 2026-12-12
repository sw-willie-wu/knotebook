import { useMemo, useRef, useState } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { useTranslation } from "react-i18next";
import type { NoteReferenceDto, ReferenceKind } from "@knotebook/shared";
import { useGroups } from "@/api/groups";
import { useNote } from "@/api/notes";
import { useSession } from "@/auth/useSession";
import { referencesKey, uploadReferenceFile, useNoteReferences, useRemoveReference } from "@/api/references";
import { FilePreviewLayer } from "@/components/file-preview/FilePreviewLayer";
import { toast } from "@/components/ui/toast";
import { useReferences } from "@/lib/references-context";
import { createPrecheckCtxProvider } from "@/uploads/precheck";
import { setCategoryCollapsed } from "./collapse-state";
import { AddLinkForm } from "./AddLinkForm";
import { LibraryPickerDialog, NotePickerDialog } from "./ReferencePickers";
import { ReferenceCategory } from "./ReferenceCategory";
import { UploadRows } from "./UploadRows";
import { useSpaceFileUploads } from "./use-space-file-uploads";

const KINDS: readonly ReferenceKind[] = ["note", "file", "link"];

export interface ReferencesContentProps {
  onPickNotes?: () => void;
  onPickFromLibrary?: (kind: "file" | "link") => void;
  onUpload?: () => void;
}

export function ReferencesContent({ onPickNotes, onPickFromLibrary, onUpload }: ReferencesContentProps) {
  const { t } = useTranslation();
  const { noteId, space, mode } = useReferences();
  const queryClient = useQueryClient();
  const groupId = space?.kind === "group" ? space.groupId : null;
  // Usage is read only where the person sees it elsewhere: the owner of a personal note, a group's managers. Anyone else would be
  // judged against their own space's numbers.
  const note = useNote(noteId ?? "", { enabled: noteId !== null }).data;
  const { user } = useSession();
  const groups = useGroups().data;
  const canViewUsage =
    note !== undefined && (groupId === null ? note.ownerId === user?.id : groups?.find((g) => g.id === groupId)?.canManageGroup === true);
  const precheckCtx = useMemo(() => createPrecheckCtxProvider(queryClient, { groupId, canViewUsage }), [queryClient, groupId, canViewUsage]);
  // Held here, above the categories that collapse or unmount, so folding "Files" does not abort a running upload.
  const uploads = useSpaceFileUploads((file, onProgress, signal) => uploadReferenceFile(noteId ?? "", file, onProgress, signal), {
    onUploaded: () => {
      if (noteId === null) return;
      void queryClient.invalidateQueries({ queryKey: referencesKey(noteId) });
      void queryClient.invalidateQueries({ queryKey: ["space-items"] });
    },
    precheckCtx,
  });
  const fileInput = useRef<HTMLInputElement>(null);
  const references = useNoteReferences(noteId, noteId !== null);
  const remove = useRemoveReference(noteId ?? "");
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  // The form belongs to the note it was opened on.
  const addingHere = adding !== null && adding === noteId;
  const [picker, setPicker] = useState<{ noteId: string; kind: "note" | "file" | "link" } | null>(null);
  const pickerHere = picker !== null && picker.noteId === noteId ? picker.kind : null;

  if (noteId === null) return null;
  const data = references.data;
  if (data === undefined) {
    return references.isError ? <p className="px-3 py-3 text-xs text-muted-foreground">{t("references.loadFailed")}</p> : null;
  }

  const addedItemIds = new Set(data.references.flatMap((r) => (r.accessible && r.kind !== "note" ? [r.itemId] : [])));
  const byKind = (kind: ReferenceKind): NoteReferenceDto[] => data.references.filter((r) => r.kind === kind);
  const visible = KINDS.filter((kind) => data.canEdit || byKind(kind).length > 0);
  const onRemove = (refId: string) => {
    remove.mutate(refId, { onError: () => toast({ title: t("references.removeFailed"), variant: "destructive" }) });
  };

  return (
    <div ref={setContainer} className="min-h-0 flex-1 overflow-y-auto pb-3">
      <FilePreviewLayer container={container} />
      {visible.length === 0 && <p className="px-3 py-4 text-sm text-muted-foreground">{t("references.noReferences")}</p>}
      {visible.map((kind) => (
        <ReferenceCategory
          key={kind}
          kind={kind}
          noteId={noteId}
          rows={byKind(kind)}
          canEdit={data.canEdit}
          isLibraryMember={data.isLibraryMember}
          actions={{
            onPickNotes: () => {
              onPickNotes?.();
              setPicker({ noteId, kind: "note" });
            },
            onPickFromLibrary: (libraryKind) => {
              onPickFromLibrary?.(libraryKind);
              if (space !== null) setPicker({ noteId, kind: libraryKind });
            },
            onUpload: () => {
              onUpload?.();
              fileInput.current?.click();
            },
            onAddLink: () => {
              setCategoryCollapsed("link", false);
              setAdding(noteId);
            },
          }}
          onRemove={onRemove}
          removeDisabled={remove.isPending}
          onCollapse={kind === "link" ? () => setAdding(null) : undefined}
          onDropFiles={kind === "file" && data.canEdit && mode === "panel" ? uploads.enqueue : undefined}
        >
          {kind === "file" && <UploadRows rows={uploads.rows} onDismiss={uploads.dismiss} />}
          {kind === "link" && addingHere && <AddLinkForm noteId={noteId} onClose={() => setAdding(null)} />}
        </ReferenceCategory>
      ))}
      <input
        ref={fileInput}
        type="file"
        multiple
        hidden
        data-testid="references-file-input"
        onChange={(e) => {
          setCategoryCollapsed("file", false);
          uploads.enqueue(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
      {pickerHere === "note" && <NotePickerDialog noteId={noteId} onClose={() => setPicker(null)} />}
      {(pickerHere === "file" || pickerHere === "link") && space !== null && (
        <LibraryPickerDialog kind={pickerHere} space={space} noteId={noteId} addedItemIds={addedItemIds} onClose={() => setPicker(null)} />
      )}
    </div>
  );
}
