import { useState } from "react";
import { useTranslation } from "react-i18next";
import type { ChatStatusDto } from "@knotebook/shared";
import { Button, type ButtonProps } from "@/components/ui/button";
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from "@/components/ui/tooltip";
import { toast } from "@/components/ui/toast";
import { isTouch } from "@/lib/layout-tiers";
import { cn } from "@/lib/utils";
import { chatReasonText } from "./ChatInput";

interface StartChatButtonProps extends Omit<ButtonProps, "onClick" | "disabled" | "aria-label" | "aria-disabled"> {
  status: ChatStatusDto | undefined;
  label: string;
  /** The button shows no text, so the label is its name. */
  iconOnly?: boolean;
  pending: boolean;
  onStart: () => void;
}

export function StartChatButton({ status, label, iconOnly, pending, onStart, title, className, ...props }: StartChatButtonProps) {
  const { t } = useTranslation();
  const [open, setOpen] = useState(false);
  const unavailable = status?.available === false;
  const why = t("chat.unavailable.withReason", { reason: chatReasonText(status?.reason, t) });
  return (
    <TooltipProvider delayDuration={300}>
      <Tooltip open={unavailable && open} onOpenChange={setOpen}>
        <TooltipTrigger asChild>
          <Button
            {...props}
            type="button"
            title={unavailable ? undefined : title}
            aria-label={unavailable ? t("chat.unavailable.button", { label }) : iconOnly ? label : undefined}
            // Not `disabled` while chat can't answer: the keyboard must still reach it to learn why.
            aria-disabled={unavailable || undefined}
            disabled={pending && !unavailable}
            onClick={() => {
              if (!unavailable) onStart();
              // A finger never gets the tooltip.
              else if (isTouch()) toast({ title: why });
            }}
            className={cn("aria-disabled:cursor-not-allowed aria-disabled:opacity-50", className)}
          />
        </TooltipTrigger>
        <TooltipContent collisionPadding={8}>{why}</TooltipContent>
      </Tooltip>
    </TooltipProvider>
  );
}
