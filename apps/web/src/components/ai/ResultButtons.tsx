import type { ReactNode } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Check, X } from "@/components/ui/icons";
import { RotateCw } from "@/components/ui/icons-extra";
import "@/i18n/note-page-strings";
import { cn } from "@/lib/utils";

export type ResultButtonSize = "desktop" | "phone";

/** For a button passed as `extra`, so that it looks like the three. */
export function resultButtonClass(size: ResultButtonSize, className?: string): string {
  return cn("border border-border bg-popover shadow-sm", size === "phone" ? "h-10 w-11" : "h-7 w-7", className);
}

interface ResultButtonsProps {
  /** Left out where the suggestion can no longer be applied or generated again: that button is not shown. */
  onApply?: () => void;
  onDiscard: () => void;
  onRegenerate?: () => void;
  busy?: boolean;
  applyDisabled?: boolean;
  applyDescribedBy?: string;
  applyControls?: string;
  size?: ResultButtonSize;
  extra?: ReactNode;
}

export function ResultButtons({ onApply, onDiscard, onRegenerate, busy, applyDisabled, applyDescribedBy, applyControls, size = "desktop", extra }: ResultButtonsProps) {
  const { t } = useTranslation();
  const button = (name: string, icon: ReactNode, onClick: () => void, className: string, rest?: Parameters<typeof Button>[0]) => (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      title={name}
      aria-label={name}
      disabled={busy}
      onClick={onClick}
      className={resultButtonClass(size, className)}
      {...rest}
    >
      {icon}
    </Button>
  );
  const iconClass = "h-4 w-4";

  return (
    <div className={cn("flex flex-wrap items-center", size === "phone" ? "gap-2" : "gap-1.5")}>
      {onApply &&
        button(
          t("ai.box.apply"),
          <Check aria-hidden="true" className={iconClass} />,
          onApply,
          // The hover colours repeat the resting ones: the ghost variant would replace them.
          "text-green-700 hover:text-green-700 dark:text-green-400 dark:hover:text-green-400",
          { disabled: busy || applyDisabled, "aria-describedby": applyDescribedBy, "aria-controls": applyControls },
        )}
      {button(t("ai.box.discard"), <X aria-hidden="true" className={iconClass} />, onDiscard, "text-destructive hover:text-destructive")}
      {onRegenerate &&
        button(t("ai.box.regenerate"), <RotateCw className={iconClass} />, onRegenerate, "text-foreground hover:text-foreground")}
      {extra}
    </div>
  );
}
