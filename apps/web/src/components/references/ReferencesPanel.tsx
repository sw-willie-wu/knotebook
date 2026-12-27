import "@/i18n/references-strings";
import { useRef } from "react";
import { useTranslation } from "react-i18next";
import { useFocusCornerBubble } from "@/components/corner-stack-state";
import { ChangeLog } from "@/components/ui/icons-extra";
import { useReferences } from "@/lib/references-context";
import { ReferenceLog } from "./ReferenceLog";
import { ReferencesContent, type ReferencesContentProps } from "./ReferencesContent";
import { ReferencesPanelShell } from "./ReferencesPanelShell";
import { useNoteReferencesOwner } from "./use-note-references-owner";

export function ReferencesPanel({ width, onWidthChange, ...contentProps }: { width: number; onWidthChange: (px: number, commit: boolean) => void } & ReferencesContentProps) {
  const { t } = useTranslation();
  const { view, showLog, showList } = useReferences();
  const owner = useNoteReferencesOwner();
  const focusBubble = useFocusCornerBubble();
  const logButtonRef = useRef<HTMLButtonElement>(null);
  const backToList = () => {
    showList();
    requestAnimationFrame(() => logButtonRef.current?.focus());
  };

  return (
    <ReferencesPanelShell
      width={width}
      onWidthChange={onWidthChange}
      subtitle={t("references.removeOnlyHint")}
      // As with Esc, the bubble takes the focus the ✕ had.
      focusAfterClose={() => focusBubble("references-bubble")}
      headerActions={
        <button
          ref={logButtonRef}
          type="button"
          aria-label={t("references.changeLog")}
          title={t("references.changeLog")}
          aria-pressed={view === "log"}
          onClick={view === "log" ? showList : showLog}
          className="rounded-sm p-1 text-muted-foreground hover:bg-accent hover:text-accent-foreground aria-pressed:bg-accent aria-pressed:text-accent-foreground"
        >
          <ChangeLog aria-hidden="true" className="h-4 w-4" />
        </button>
      }
    >
      {view === "log" && <ReferenceLog onBack={backToList} />}
      {/* Stays mounted behind the log: unmounting it would abort the uploads it owns. */}
      <div hidden={view === "log"} className="contents">
        <ReferencesContent owner={owner} {...contentProps} />
      </div>
    </ReferencesPanelShell>
  );
}
