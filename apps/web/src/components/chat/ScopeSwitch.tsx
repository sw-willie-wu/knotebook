import { useTranslation } from "react-i18next";
import { BOX_TOOL_BUTTON } from "@/components/composer/box-button";
import { Funnel, FunnelOff } from "@/components/ui/icons-extra";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

interface ScopeSwitchProps {
  /** Undefined until it is known: drawn as "all notes" and disabled, so the question box never changes its shape. */
  referencesOnly: boolean | undefined;
  onChange: (referencesOnly: boolean) => void;
  disabled?: boolean;
}

/** The name says where answers look now, the tooltip what a press does. */
export function ScopeSwitch({ referencesOnly, onChange, disabled }: ScopeSwitchProps) {
  const { t } = useTranslation();
  const Icon = referencesOnly ? Funnel : FunnelOff;
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>
          <button
            type="button"
            disabled={disabled || referencesOnly === undefined}
            aria-label={t("chat.scope.label", { scope: t(referencesOnly ? "chat.scope.references" : "chat.scope.all") })}
            // The focus stays where it is, so a phone's keyboard stays open.
            onPointerDown={(event) => event.preventDefault()}
            onClick={() => onChange(!referencesOnly)}
            className={BOX_TOOL_BUTTON}
          >
            <Icon className="h-4 w-4" />
          </button>
        </TooltipTrigger>
        <TooltipContent collisionPadding={8}>{t(referencesOnly ? "chat.scope.referencesHint" : "chat.scope.allHint")}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
