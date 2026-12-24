import "@/i18n/references-strings";
import { useRef, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { ChangeLog } from "@/components/ui/icons-extra";
import { useReferences } from "@/lib/references-context";
import { ReferenceLog } from "./ReferenceLog";
import { ReferencesContent, type ReferencesContentProps } from "./ReferencesContent";
import { ReferencesSheetShell } from "./ReferencesSheetShell";
import { useNoteReferencesOwner } from "./use-note-references-owner";

export function ReferencesSheet({ returnFocusRef, ...contentProps }: { returnFocusRef?: RefObject<HTMLElement | null> } & ReferencesContentProps) {
  const { t } = useTranslation();
  const { view, showLog, showList } = useReferences();
  const owner = useNoteReferencesOwner();
  const logButtonRef = useRef<HTMLButtonElement>(null);
  const backToList = () => {
    showList();
    requestAnimationFrame(() => logButtonRef.current?.focus());
  };

  return (
    <ReferencesSheetShell
      returnFocusRef={returnFocusRef}
      subtitle={t("references.removeOnlyHint")}
      headerActions={
        <Button
          ref={logButtonRef}
          type="button"
          variant="ghost"
          size="icon"
          className="h-11 w-11"
          aria-label={t("references.changeLog")}
          title={t("references.changeLog")}
          aria-pressed={view === "log"}
          onClick={view === "log" ? showList : showLog}
        >
          <ChangeLog aria-hidden="true" className="h-5 w-5" />
        </Button>
      }
    >
      {view === "log" && <ReferenceLog onBack={backToList} touch />}
      {/* Stays mounted behind the log: unmounting it would abort the uploads it owns. `contents` keeps the content's own flex sizing; the marker enables the larger touch targets below it. */}
      <div hidden={view === "log"} data-touch="" className="group/refs contents">
        <ReferencesContent owner={owner} {...contentProps} />
      </div>
    </ReferencesSheetShell>
  );
}
