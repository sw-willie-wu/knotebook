import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { NoteReferenceDto, ReferenceKind } from "@knotebook/shared";
import { useNoteReferences, useRemoveReference } from "@/api/references";
import { FilePreviewLayer } from "@/components/file-preview/FilePreviewLayer";
import { toast } from "@/components/ui/toast";
import { useReferences } from "@/lib/references-context";
import { setCategoryCollapsed } from "./collapse-state";
import { AddLinkForm } from "./AddLinkForm";
import { LibraryPickerDialog, NotePickerDialog } from "./ReferencePickers";
import { ReferenceCategory } from "./ReferenceCategory";

const KINDS: readonly ReferenceKind[] = ["note", "file", "link"];

export interface ReferencesContentProps {
  onPickNotes?: () => void;
  onPickFromLibrary?: (kind: "file" | "link") => void;
  onUpload?: () => void;
}

export function ReferencesContent({ onPickNotes, onPickFromLibrary, onUpload }: ReferencesContentProps) {
  const { t } = useTranslation();
  const { noteId, space } = useReferences();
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
            onUpload,
            onAddLink: () => {
              setCategoryCollapsed("link", false);
              setAdding(noteId);
            },
          }}
          onRemove={onRemove}
          removeDisabled={remove.isPending}
          onCollapse={kind === "link" ? () => setAdding(null) : undefined}
        >
          {kind === "link" && addingHere && <AddLinkForm noteId={noteId} onClose={() => setAdding(null)} />}
        </ReferenceCategory>
      ))}
      {pickerHere === "note" && <NotePickerDialog noteId={noteId} onClose={() => setPicker(null)} />}
      {(pickerHere === "file" || pickerHere === "link") && space !== null && (
        <LibraryPickerDialog kind={pickerHere} space={space} noteId={noteId} addedItemIds={addedItemIds} onClose={() => setPicker(null)} />
      )}
    </div>
  );
}
