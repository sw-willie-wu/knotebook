import { forwardRef, useEffect, useRef, useState, type ComponentPropsWithoutRef } from "react";
import { useTranslation } from "react-i18next";
import { Dialog as DialogPrimitive } from "radix-ui";
import { SAFE_INSETS } from "@/components/ui/safe-area";
import { Popover, PopoverContent, PopoverTrigger } from "@/components/ui/popover";
import { toast } from "@/components/ui/toast";
import { useChatHolder } from "@/lib/chat-holder";
import { useIsPhone } from "@/lib/layout-tiers";
import { cn } from "@/lib/utils";
import { useConversationQuery } from "./chat-api";
import { UsageCard, usageColor, usagePercent, type CondenseAction } from "./UsageCard";
import { useChatStore } from "./use-chat-store";
import "./usage.css";

/** A row narrower than this has no room for the card at its own width. */
const NARROW_ROW = 300;
const CARD_WIDTH = 288;

const RingButton = forwardRef<HTMLButtonElement, ComponentPropsWithoutRef<"button"> & { percent: number }>(function RingButton({ percent, ...props }, ref) {
  const { t } = useTranslation();
  return (
    <button
      ref={ref}
      type="button"
      aria-label={t("chat.usage.label", { percent })}
      title={t("chat.usage.title", { percent })}
      className="relative flex h-4 cursor-pointer items-center gap-[5px] rounded-sm tabular-nums outline-none after:absolute after:-inset-x-1 after:-top-1.5 after:-bottom-2 focus-visible:ring-1 focus-visible:ring-ring"
      {...props}
    >
      <svg aria-hidden="true" width="14" height="14" viewBox="0 0 14 14" fill="none" strokeWidth="2.5">
        <circle cx="7" cy="7" r="5.5" className="stroke-muted-foreground/25" />
        {percent > 0 && (
          <circle data-testid="usage-ring" cx="7" cy="7" r="5.5" pathLength="100" strokeDasharray={`${Math.min(percent, 100)} 100`} transform="rotate(-90 7 7)" style={{ stroke: usageColor(percent) }} />
        )}
      </svg>
      <span className="kb-usage-percent">{percent}%</span>
    </button>
  );
});

/** The line under the question box: the reminder about AI answers, and how full the conversation's last request was. */
export function UsageFooter({ conversationId, available }: { conversationId: string; available: boolean }) {
  const { t } = useTranslation();
  const { store, snapshot } = useChatStore();
  const userId = useChatHolder().userId ?? "";
  // Only what the conversation view has read: the box asks for nothing itself.
  const usage = useConversationQuery(userId, conversationId, { enabled: false }).data?.usage;
  const phone = useIsPhone();
  const rowRef = useRef<HTMLDivElement>(null);
  const ringRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [rowWidth, setRowWidth] = useState(0);

  const condensing = snapshot.condensing[conversationId];
  let action: CondenseAction = "ready";
  if (condensing === "working") action = "working";
  else if (conversationId in snapshot.runningById) action = "answering";
  else if (usage !== undefined && usage.condense !== "ready") action = usage.condense;
  else if (!available) action = "unavailable";
  else if (condensing === "failed") action = "failed";

  // A refusal says why under the question box, which the card covers.
  const refusal = snapshot.sendError[conversationId];
  useEffect(() => {
    if (refusal !== undefined) setOpen(false);
  }, [refusal]);

  // Clicking into the question box closes the card, and only the card says that it didn't work.
  const wasWorking = useRef(false);
  useEffect(() => {
    if (wasWorking.current && action === "failed" && !open) toast({ title: t("chat.condense.failed"), variant: "destructive" });
    wasWorking.current = action === "working";
  }, [action, open, t]);

  const onOpenChange = (next: boolean) => {
    if (next) setRowWidth(rowRef.current?.clientWidth ?? 0);
    setOpen(next);
  };
  const narrow = rowWidth > 0 && rowWidth <= NARROW_ROW;
  const condense = () => store.condense(conversationId);

  let ring = null;
  if (usage !== undefined) {
    const percent = usagePercent(usage);
    ring = phone ? (
      <>
        <RingButton ref={ringRef} percent={percent} aria-haspopup="dialog" aria-expanded={open} onClick={() => onOpenChange(true)} />
        {/* No Trigger or Overlay: either one makes the entry bundle export more of the dialog to this chunk. The content covers the screen and is its own backdrop. */}
        <DialogPrimitive.Root open={open} onOpenChange={onOpenChange}>
          <DialogPrimitive.Portal>
            <DialogPrimitive.Content
              aria-describedby={undefined}
              tabIndex={-1}
              // The sheet itself, not its button: a focus ring there would look like something had been chosen.
              onOpenAutoFocus={(event) => {
                event.preventDefault();
                (event.currentTarget as HTMLElement).focus();
              }}
              onCloseAutoFocus={(event) => {
                event.preventDefault();
                ringRef.current?.focus();
              }}
              onClick={(event) => {
                if (event.target === event.currentTarget) setOpen(false);
              }}
              className="fixed inset-0 z-50 flex flex-col justify-end bg-black/40 outline-none"
            >
              <DialogPrimitive.Title className="sr-only">{t("chat.usage.name")}</DialogPrimitive.Title>
              <div className={cn("max-h-[85dvh] overflow-y-auto rounded-t-2xl border-t border-border bg-popover text-popover-foreground", SAFE_INSETS)}>
                <div className="px-5 pt-[18px] pb-6">
                  <UsageCard usage={usage} action={action} onCondense={condense} sheet />
                </div>
              </div>
            </DialogPrimitive.Content>
          </DialogPrimitive.Portal>
        </DialogPrimitive.Root>
      </>
    ) : (
      <Popover open={open} onOpenChange={onOpenChange}>
        <PopoverTrigger asChild>
          <RingButton percent={percent} />
        </PopoverTrigger>
        <PopoverContent
          side="top"
          align="end"
          sideOffset={8}
          // Out to near the row's edge: the ring sits inside the row's padding.
          alignOffset={-14}
          aria-label={t("chat.usage.name")}
          data-narrow={narrow || undefined}
          style={{ width: narrow ? rowWidth - 4 : CARD_WIDTH }}
          className="group/usage max-h-(--radix-popover-content-available-height) overflow-y-auto rounded-[10px] p-3 shadow-lg data-[narrow]:p-2.5"
        >
          <UsageCard usage={usage} action={action} onCondense={condense} />
        </PopoverContent>
      </Popover>
    );
  }

  return (
    <div className="kb-usage-wrap">
      <div ref={rowRef} className="kb-usage-row mt-1 flex min-h-4 items-center gap-2 px-[18px] text-xs leading-4 text-muted-foreground">
        <p className="min-w-0 flex-1 break-words">{t("chat.answer.label")}</p>
        <div className="kb-usage-slot flex shrink-0 justify-end">{ring}</div>
      </div>
    </div>
  );
}
