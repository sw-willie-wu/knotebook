import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { ChevronDown, ChevronUp } from "@/components/ui/icons";
import "@/i18n/note-page-strings";

export interface SuggestionBarProps {
  /** 1-based. */
  position: number;
  total: number;
  onStep: (by: 1 | -1) => void;
  onApplyAll: () => void;
  onDropAll: () => void;
  applyDisabled: boolean;
  dropDisabled: boolean;
}

export function SuggestionBar({ position, total, onStep, onApplyAll, onDropAll, applyDisabled, dropDisabled }: SuggestionBarProps) {
  const { t } = useTranslation();
  const step = (name: string, icon: typeof ChevronUp, by: 1 | -1) => {
    const Icon = icon;
    return (
      <Button type="button" variant="ghost" size="icon" className="w-7 text-muted-foreground" title={name} aria-label={name} onClick={() => onStep(by)}>
        <Icon aria-hidden="true" className="h-4 w-4" />
      </Button>
    );
  };
  const label = t("editSuggestions.bar", { count: total });
  return (
    <div role="group" aria-label={label} data-testid="edit-suggestion-bar" className="@container border-b border-border">
      <div className="flex min-h-11 flex-wrap items-center gap-x-3 px-5 py-1.5 text-sm max-sm:px-3">
        {/* In a narrow column the position alone says it; the group still carries the name. */}
        <span className="hidden @md:inline">{label}</span>
        <div className="flex items-center gap-0.5 tabular-nums">
          {step(t("editSuggestions.prev"), ChevronUp, -1)}
          <span aria-live="polite">{`${position}/${total}`}</span>
          {step(t("editSuggestions.next"), ChevronDown, 1)}
        </div>
        <div className="ml-auto flex items-center gap-1">
          <Button type="button" variant="brandDeep" size="sm" disabled={applyDisabled} onClick={onApplyAll}>
            {t("editSuggestions.applyAll")}
          </Button>
          <Button type="button" variant="ghost" size="sm" disabled={dropDisabled} onClick={onDropAll}>
            {t("editSuggestions.dropAll")}
          </Button>
        </div>
      </div>
    </div>
  );
}
