import { useRef, useState } from "react";
import { useTranslation } from "react-i18next";
import type { NoteReferenceDto, ReferenceKind } from "@knotebook/shared";
import { FilePreviewLayer } from "@/components/file-preview/FilePreviewLayer";
import { toast } from "@/components/ui/toast";
import { useReferences } from "@/lib/references-context";
import { setCategoryCollapsed } from "./collapse-state";
import { AddLinkForm } from "./AddLinkForm";
import type { ReferencesOwner } from "./owner";
import { LibraryPickerDialog, NotePickerDialog } from "./ReferencePickers";
import { ReferenceCategory } from "./ReferenceCategory";
import { UploadRows } from "./UploadRows";
import { useSpaceFileUploads } from "./use-space-file-uploads";

export interface ReferencesContentProps {
  onPickNotes?: () => void;
  onPickFromLibrary?: (kind: "file" | "link") => void;
  onUpload?: () => void;
}

export function ReferencesContent({ owner, onPickNotes, onPickFromLibrary, onUpload }: { owner: ReferencesOwner } & ReferencesContentProps) {
  const { t } = useTranslation();
  const { mode } = useReferences();
  // Held here, above the categories that collapse or unmount, so folding "Files" does not abort a running upload.
  const uploads = useSpaceFileUploads(owner.upload.send, { onUploaded: owner.upload.onUploaded, precheckCtx: owner.upload.precheckCtx });
  const fileInput = useRef<HTMLInputElement>(null);
  const [container, setContainer] = useState<HTMLDivElement | null>(null);
  const [adding, setAdding] = useState<string | null>(null);
  // The form belongs to the owner it was opened on.
  const addingHere = adding !== null && adding === owner.key;
  const [picker, setPicker] = useState<{ key: string; kind: "note" | "file" | "link" } | null>(null);
  const pickerHere = picker !== null && picker.key === owner.key ? picker.kind : null;

  const data = owner.list.data;
  if (data === undefined) {
    return owner.list.isError ? <p className="px-3 py-3 text-xs text-muted-foreground">{t("references.loadFailed")}</p> : null;
  }

  const addedItemIds = new Set(data.references.flatMap((r) => (r.accessible && r.kind !== "note" ? [r.itemId] : [])));
  const byKind = (kind: ReferenceKind): NoteReferenceDto[] => data.references.filter((r) => r.kind === kind);
  const visible = owner.kinds.filter((kind) => data.canEdit || byKind(kind).length > 0);
  const onRemove = (refId: string) => {
    owner.remove.mutate(refId, { onError: () => toast({ title: t("references.removeFailed"), variant: "destructive" }) });
  };

  return (
    <div ref={setContainer} className="min-h-0 flex-1 overflow-y-auto pb-3">
      <FilePreviewLayer container={container} />
      {visible.length === 0 && <p className="px-3 py-4 text-sm text-muted-foreground">{t("references.noReferences")}</p>}
      {visible.map((kind) => (
        <ReferenceCategory
          key={kind}
          kind={kind}
          owner={owner}
          rows={byKind(kind)}
          canEdit={data.canEdit}
          isLibraryMember={data.isLibraryMember}
          actions={{
            onPickNotes: () => {
              onPickNotes?.();
              setPicker({ key: owner.key, kind: "note" });
            },
            onPickFromLibrary: (libraryKind) => {
              onPickFromLibrary?.(libraryKind);
              if (owner.space !== null) setPicker({ key: owner.key, kind: libraryKind });
            },
            onUpload: () => {
              onUpload?.();
              fileInput.current?.click();
            },
            onAddLink: () => {
              setCategoryCollapsed("link", false);
              setAdding(owner.key);
            },
          }}
          onRemove={onRemove}
          removeDisabled={owner.remove.isPending}
          onCollapse={kind === "link" ? () => setAdding(null) : undefined}
          onDropFiles={kind === "file" && data.canEdit && mode === "panel" ? uploads.enqueue : undefined}
        >
          {kind === "file" && <UploadRows rows={uploads.rows} onDismiss={uploads.dismiss} />}
          {kind === "link" && addingHere && <AddLinkForm owner={owner} onClose={() => setAdding(null)} />}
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
      {pickerHere === "note" && <NotePickerDialog owner={owner} onClose={() => setPicker(null)} />}
      {(pickerHere === "file" || pickerHere === "link") && owner.space !== null && (
        <LibraryPickerDialog kind={pickerHere} space={owner.space} owner={owner} addedItemIds={addedItemIds} onClose={() => setPicker(null)} />
      )}
    </div>
  );
}
