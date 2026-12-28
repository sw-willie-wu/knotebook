import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { NoteReferenceDto, ReferenceKind } from "@knotebook/shared";
import { ChevronDown, Plus } from "@/components/ui/icons";
import { cn } from "@/lib/utils";
import { useCategoryCollapsed } from "./collapse-state";
import type { ReferencesOwner } from "./owner";
import { PickList, UploadTray } from "./reference-icons";
import { ReferenceRow } from "./ReferenceRow";

const HEADER_BUTTON = "flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md p-0 text-brand-on-soft hover:bg-brand-soft-strong disabled:opacity-40 disabled:hover:bg-transparent"
  + " group-data-touch/refs:h-11 group-data-touch/refs:w-11";

export interface CategoryActions {
  onPickNotes?: () => void;
  onPickFromLibrary?: (kind: "file" | "link") => void;
  onUpload?: () => void;
  onAddLink: () => void;
}

export const hasFiles = (e: { dataTransfer: DataTransfer | null }) => Array.from(e.dataTransfer?.types ?? []).includes("Files");

export function ReferenceCategory({
  kind,
  owner,
  rows,
  canEdit,
  isLibraryMember,
  actions,
  onRemove,
  removeDisabled,
  onCollapse,
  onDropFiles,
  children,
}: {
  kind: ReferenceKind;
  owner: Pick<ReferencesOwner, "fileHref" | "pickNotesLabel" | "noteLinkState" | "fileEmptyHint">;
  rows: NoteReferenceDto[];
  canEdit: boolean;
  isLibraryMember: boolean;
  actions: CategoryActions;
  onRemove: (refId: string) => void;
  removeDisabled: boolean;
  /** Called when the header toggle collapses the category, so a form rendered as `children` can close with it. */
  onCollapse?: () => void;
  onDropFiles?: (files: File[]) => void;
  children?: ReactNode;
}) {
  const { t } = useTranslation();
  const [collapsed, toggle, setCollapsed] = useCategoryCollapsed(kind);
  const name = t(`references.${kind}`);
  const button = (label: string, icon: ReactNode, onClick: (() => void) | undefined) => (
    <button type="button" aria-label={label} title={label} disabled={onClick === undefined} onClick={onClick} className={HEADER_BUTTON}>
      {icon}
    </button>
  );
  const icon = "h-4 w-4";

  return (
    <section
      className="pt-2"
      data-testid={`references-category-${kind}`}
      onDragOver={onDropFiles && ((e) => hasFiles(e) && e.preventDefault())}
      onDrop={
        onDropFiles &&
        ((e) => {
          if (!hasFiles(e)) return;
          e.preventDefault();
          setCollapsed(false);
          onDropFiles(Array.from(e.dataTransfer.files));
        })
      }
    >
      <div className="mx-2 flex items-center gap-0.5 rounded-lg bg-brand-soft py-0.5 pl-2 pr-1">
        <button type="button" aria-expanded={!collapsed}
          onClick={() => {
            if (!collapsed) onCollapse?.();
            toggle();
          }} className="flex min-w-0 flex-1 items-center gap-1.5 py-1 text-left group-data-touch/refs:min-h-11 text-xs font-semibold tracking-wide text-brand-on-soft">
          <ChevronDown aria-hidden="true" className={cn("h-3 w-3 shrink-0 transition-transform", collapsed && "-rotate-90")} />
          {name}{" "}
          <span className="rounded-full bg-card px-[7px] text-[11px] font-semibold leading-[18px] tracking-normal text-brand-on-soft">{rows.length}</span>
        </button>
        {canEdit && kind === "note" && button(owner.pickNotesLabel ?? t("references.pickNotes"), <PickList className={icon} />, actions.onPickNotes)}
        {canEdit && kind === "file" && button(t("references.upload"), <UploadTray className={icon} />, actions.onUpload)}
        {canEdit && kind === "link" && button(t("references.addLink"), <Plus aria-hidden="true" className={icon} />, actions.onAddLink)}
        {canEdit && isLibraryMember && kind !== "note" && button(t("references.pickFromLibrary"), <PickList className={icon} />, actions.onPickFromLibrary && (() => actions.onPickFromLibrary!(kind)))}
      </div>
      {!collapsed && (
        <>
          {children}
          {rows.length === 0 ? (
            canEdit && (
              <>
                <p className="py-1.5 pl-[34px] pr-2 text-[13px] text-muted-foreground">{t("references.emptyCategory")}</p>
                {kind === "file" && owner.fileEmptyHint && <p className="pb-1.5 pl-[34px] pr-2 text-[13px] text-muted-foreground">{t("references.emptyFilesHint")}</p>}
              </>
            )
          ) : (
            <ul className="m-0 list-none py-0.5 pl-0">
              {rows.map((reference) => (
                <ReferenceRow key={reference.id} reference={reference} owner={owner} canEdit={canEdit} onRemove={onRemove} removeDisabled={removeDisabled} />
              ))}
            </ul>
          )}
        </>
      )}
    </section>
  );
}
