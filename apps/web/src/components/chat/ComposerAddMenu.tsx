import { lazy, useEffect, useRef, useState, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import type { ReferencesOwner } from "@/components/references/owner";
import { PickList, UploadTray } from "@/components/references/reference-icons";
import { ReferencesLazyBoundary } from "@/components/references/ReferencesLazyBoundary";
import type { SpaceFileUploadRow } from "@/components/references/use-space-file-uploads";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { ROW_ICON_HIT } from "@/components/ui/hit-area";
import { Link, Plus, X } from "@/components/ui/icons";

// The pickers and the link form carry the references string pack; a static import would pull it into the chat chunk.
const NotePickerDialog = lazy(() => import("@/components/references/ReferencesLazy").then((m) => ({ default: m.NotePickerDialog })));
const LibraryPickerDialog = lazy(() => import("@/components/references/ReferencesLazy").then((m) => ({ default: m.LibraryPickerDialog })));
const AddLinkDialog = lazy(() => import("@/components/references/ReferencesLazy").then((m) => ({ default: m.AddLinkDialog })));

export type ComposerAddDialog = "library" | "link" | "notes";

export interface ComposerAddControl {
  triggerRef: RefObject<HTMLButtonElement | null>;
  inputRef: RefObject<HTMLInputElement | null>;
  dialog: ComposerAddDialog | null;
  setDialog: (dialog: ComposerAddDialog | null) => void;
  /** Set by a menu item; the dialog mounts once the menu has closed. */
  openingRef: RefObject<ComposerAddDialog | null>;
}

/** Shared by `ComposerAddMenu` (the "+" and its menu, in the composer's `add` slot) and `ComposerAddHost` (file input and dialogs, outside the composer). */
export function useComposerAdd(): ComposerAddControl {
  const triggerRef = useRef<HTMLButtonElement>(null);
  const inputRef = useRef<HTMLInputElement>(null);
  const openingRef = useRef<ComposerAddDialog | null>(null);
  const [dialog, setDialog] = useState<ComposerAddDialog | null>(null);
  return { triggerRef, inputRef, dialog, setDialog, openingRef };
}

const ITEM_ICON = "mr-2 h-4 w-4 shrink-0 text-muted-foreground";

export function ComposerAddMenu({
  control,
  side,
  disabled,
  defaultOpen,
  autoFocus,
}: {
  control: ComposerAddControl;
  /** "top" when the composer sits at the bottom of a conversation, "bottom" on the home page. */
  side: "top" | "bottom";
  disabled?: boolean;
  defaultOpen?: boolean;
  autoFocus?: boolean;
}) {
  const { t } = useTranslation();
  const { triggerRef, inputRef, openingRef, setDialog } = control;

  useEffect(() => {
    if (autoFocus) triggerRef.current?.focus();
    // Only on mount: a menu opened as soon as it loads.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  return (
    <DropdownMenu phoneSheet defaultOpen={defaultOpen}>
      <DropdownMenuTrigger asChild>
        <Button
          ref={triggerRef}
          type="button"
          variant="ghost"
          size="icon"
          disabled={disabled}
          aria-label={t("composer.add")}
          className="h-9 w-9 shrink-0 rounded-full text-muted-foreground aria-expanded:bg-accent aria-expanded:text-foreground"
        >
          <Plus className="h-5 w-5" />
        </Button>
      </DropdownMenuTrigger>
      <DropdownMenuContent
        side={side}
        align="start"
        sheetTitle={t("composer.add")}
        className="min-w-[232px]"
        onCloseAutoFocus={(event) => {
          const next = openingRef.current;
          if (next === null) return;
          openingRef.current = null;
          // A dialog returns focus to whatever held it when it mounted, so "+" must hold it first.
          event.preventDefault();
          triggerRef.current?.focus();
          setDialog(next);
        }}
      >
        {/* The file picker opens only inside the person's gesture, so the click can't wait for the menu to close. */}
        <DropdownMenuItem onSelect={() => inputRef.current?.click()}>
          <UploadTray className={ITEM_ICON} />
          {t("chat.composer.upload")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => (openingRef.current = "library")}>
          <PickList className={ITEM_ICON} />
          {t("chat.composer.library")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => (openingRef.current = "link")}>
          <Link className={ITEM_ICON} />
          {t("chat.composer.link")}
        </DropdownMenuItem>
        <DropdownMenuItem onSelect={() => (openingRef.current = "notes")}>
          <PickList className={ITEM_ICON} />
          {t("chat.composer.notes")}
        </DropdownMenuItem>
      </DropdownMenuContent>
    </DropdownMenu>
  );
}

export type ComposerAddOwner = Pick<ReferencesOwner, "useAdd" | "useAddLink" | "noteCandidates" | "pickNotesLabel" | "space">;

/** Rendered outside the composer's form: the dialogs' forms would otherwise submit it through the React tree, and the file input must outlive the menu. */
export function ComposerAddHost({
  control,
  multiple,
  onFiles,
  owner,
  addedItemIds,
}: {
  control: ComposerAddControl;
  multiple: boolean;
  onFiles: (files: File[]) => void;
  owner: ComposerAddOwner;
  addedItemIds: ReadonlySet<string>;
}) {
  const { dialog, setDialog, inputRef } = control;
  const close = () => setDialog(null);
  return (
    <>
      <input
        ref={inputRef}
        type="file"
        multiple={multiple}
        hidden
        data-testid="composer-file-input"
        onChange={(e) => {
          onFiles(Array.from(e.target.files ?? []));
          e.target.value = "";
        }}
      />
      {dialog !== null && (
        <ReferencesLazyBoundary noteId={null} resetKey={dialog}>
          {dialog === "notes" && <NotePickerDialog owner={owner} onClose={close} />}
          {dialog === "library" && owner.space !== null && (
            <LibraryPickerDialog kind="file" kindSwitch space={owner.space} owner={owner} addedItemIds={addedItemIds} onClose={close} />
          )}
          {dialog === "link" && <AddLinkDialog owner={owner} onClose={close} />}
        </ReferencesLazyBoundary>
      )}
    </>
  );
}

function percentOf(row: Pick<SpaceFileUploadRow, "loaded" | "total">): number {
  return Math.min(100, Math.round((row.loaded / Math.max(row.total, 1)) * 100));
}

export function UploadChip({ row, onCancel }: { row: SpaceFileUploadRow; onCancel: () => void }) {
  const { t } = useTranslation();
  const failed = row.status === "failed";
  const percent = percentOf(row);
  return (
    <div
      className={`inline-flex min-h-8 max-w-full items-center gap-2 rounded-lg pl-2.5 pr-1 text-xs ${failed ? "bg-destructive/10 text-destructive" : "bg-brand-soft text-brand-on-soft"}`}
    >
      {failed ? (
        <p role="alert" className="min-w-0 break-words py-1.5">
          {t("chat.composer.uploadFailed", { name: row.fileName, reason: row.error ?? "" })}
        </p>
      ) : (
        <>
          <span className="min-w-0 truncate font-medium">{row.fileName}</span>
          {row.status === "uploading" && (
            <>
              <span
                role="progressbar"
                aria-label={row.fileName}
                aria-valuemin={0}
                aria-valuemax={100}
                aria-valuenow={percent}
                className="h-1 w-14 shrink-0 overflow-hidden rounded-full bg-card"
              >
                <span className="block h-full bg-brand" style={{ width: `${percent}%` }} />
              </span>
              <span className="shrink-0 tabular-nums">{percent}%</span>
            </>
          )}
        </>
      )}
      <button
        type="button"
        aria-label={t(failed ? "chat.composer.dismissUpload" : "chat.composer.cancelUpload", { name: row.fileName })}
        onClick={onCancel}
        className={`flex h-6 w-6 shrink-0 items-center justify-center rounded-md hover:bg-accent ${ROW_ICON_HIT}`}
      >
        <X aria-hidden="true" className="h-3.5 w-3.5" />
      </button>
    </div>
  );
}

export function UploadChips({ rows, onDismiss }: { rows: readonly SpaceFileUploadRow[]; onDismiss: (rowId: string) => void }) {
  if (rows.length === 0) return null;
  return (
    <div className="flex max-h-24 flex-wrap gap-1.5 overflow-y-auto px-1 pb-1.5">
      {rows.map((row) => (
        <UploadChip key={row.id} row={row} onCancel={() => onDismiss(row.id)} />
      ))}
    </div>
  );
}
