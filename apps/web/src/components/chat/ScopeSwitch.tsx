import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Funnel, FunnelOff } from "@/components/ui/icons-extra";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";

interface ScopeSwitchProps {
  referencesOnly: boolean;
  onChange: (referencesOnly: boolean) => void;
  className: string;
  iconClassName?: string;
  /** A plain button carrying only `className`, like the others in a panel's header. */
  plain?: boolean;
  disabled?: boolean;
  /** Pressing it leaves the focus where it is, so a phone's keyboard stays open. */
  keepFocus?: boolean;
}

/** The name says where answers look now, the tooltip what a press does. */
export function ScopeSwitch({ referencesOnly, onChange, className, iconClassName = "h-4 w-4", plain, disabled, keepFocus }: ScopeSwitchProps) {
  const { t } = useTranslation();
  const Icon = referencesOnly ? Funnel : FunnelOff;
  const props = {
    type: "button" as const,
    disabled,
    "aria-label": t("chat.scope.label", { scope: t(referencesOnly ? "chat.scope.references" : "chat.scope.all") }),
    onPointerDown: keepFocus ? (event: { preventDefault: () => void }) => event.preventDefault() : undefined,
    onClick: () => onChange(!referencesOnly),
    className,
    children: <Icon className={iconClassName} />,
  };
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip>
        <TooltipTrigger asChild>{plain ? <button {...props} /> : <Button variant="ghost" size="icon" {...props} />}</TooltipTrigger>
        <TooltipContent collisionPadding={8}>{t(referencesOnly ? "chat.scope.referencesHint" : "chat.scope.allHint")}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
