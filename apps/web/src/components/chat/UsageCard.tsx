import type { TFunction } from "i18next";
import { useTranslation } from "react-i18next";
import type { ChatUsageDto } from "@knotebook/shared";
import { Button } from "@/components/ui/button";
import { CircleAlert } from "@/components/ui/icons-extra";
import { cn } from "@/lib/utils";
import { ThinkingDots } from "./RunProgress";

const PARTS = ["fixed", "memory", "question", "read"] as const;

export type CondenseAction = "ready" | "failed" | "working" | "answering" | "single" | "done" | "unavailable";

const ACTION_TEXT = {
  failed: "chat.condense.failed",
  working: "chat.condense.working",
  answering: "chat.condense.answering",
  single: "chat.condense.single",
  done: "chat.condense.done",
} as const;

/** As shown, so that the colour always agrees with the number. */
export function usagePercent(usage: ChatUsageDto): number {
  return Math.round((usage.total / usage.limit) * 100);
}

export function usageColor(percent: number): string {
  return percent >= 80 ? "var(--kb-usage-high)" : percent >= 60 ? "var(--kb-usage-mid)" : "var(--kb-usage-low)";
}

/** What "K" stands for, by the limit: sizes like 65,536 are round only in 1,024s, and ones like 128,000 in 1,000s. */
function kilo(limit: number): number {
  return limit % 1000 !== 0 && limit % 1024 === 0 ? 1024 : 1000;
}

function tokens(value: number, unit: number): string {
  if (value < 100) return String(value);
  const thousands = value / unit;
  return `${thousands < 10 ? Number(thousands.toFixed(1)) : Math.round(thousands)}K`;
}

function partText(value: number, unit: ChatUsageDto["unit"], divisor: number, language: string, t: TFunction): string {
  return unit === "token" ? t("chat.usage.partTokens", { value: tokens(value, divisor) }) : t("chat.usage.partChars", { value: value.toLocaleString(language) });
}

export function UsageCard({ usage, action, onCondense, sheet = false }: { usage: ChatUsageDto; action: CondenseAction; onCondense(): void; sheet?: boolean }) {
  const { t, i18n } = useTranslation();
  const { unit, limit, total, parts, reported } = usage;
  const afterCondensing = usage.estimatedAfterCondensing === true;
  const about = afterCondensing || (unit === "token" && !reported);
  const divisor = kilo(limit);
  const amounts =
    unit === "token"
      ? t("chat.usage.tokens", { used: tokens(total, divisor), limit: tokens(limit, divisor) })
      : t("chat.usage.chars", { used: total.toLocaleString(i18n.language), limit: limit.toLocaleString(i18n.language) });
  const off = action !== "ready" && action !== "failed";

  return (
    <div className="tabular-nums">
      <p className={cn("flex flex-wrap justify-between gap-x-2", sheet ? "text-base leading-6" : "text-[13px] leading-5")}>
        <span className="font-semibold">{t(about ? "chat.usage.totalAbout" : "chat.usage.total", { percent: usagePercent(usage) })}</span>
        <span>{amounts}</span>
      </p>
      <div aria-hidden="true" className="my-1.5 flex h-2.5 gap-0.5 overflow-hidden rounded-[3px] bg-muted-foreground/20">
        {PARTS.filter((part) => parts[part] > 0).map((part) => (
          <span key={part} data-part={part} className="h-full min-w-[3px] shrink grow-0" style={{ width: `${(parts[part] / limit) * 100}%`, background: `var(--kb-usage-${part})` }} />
        ))}
      </div>
      <div className={cn("text-muted-foreground", sheet ? "text-sm leading-5" : "text-xs leading-[18px]")}>
        {afterCondensing ? (
          <p>{t("chat.usage.afterCondensing")}</p>
        ) : (
          <>
            <p>{t("chat.usage.sent")}</p>
            {unit === "token" && <p>{t(reported ? "chat.usage.estimated" : "chat.usage.unreported")}</p>}
          </>
        )}
      </div>
      <ul className="mt-2 border-t border-border pt-1">
        {PARTS.map((part) => (
          <li key={part} className={cn("flex items-center gap-2 whitespace-nowrap", sheet ? "text-[15px] leading-[30px]" : "text-[13px] leading-6")}>
            <span aria-hidden="true" className="size-2.5 shrink-0 rounded-[2px]" style={{ background: `var(--kb-usage-${part})` }} />
            <span>{t(`chat.usage.part.${part}`)}</span>
            {part === "memory" && usage.summary === true && (
              <span className={cn("rounded border border-border px-[5px] text-muted-foreground", sheet ? "text-xs leading-4" : "text-[11px] leading-4")}>{t("chat.usage.hasSummary")}</span>
            )}
            <span className="ml-auto">{partText(parts[part], unit, divisor, i18n.language, t)}</span>
          </li>
        ))}
      </ul>
      {/* Stacked where the card is as narrow as a phone's or a narrow panel's: the reason goes above the button. */}
      <div
        className={cn(
          "mt-2 flex items-center justify-end gap-2 border-t border-border pt-2 group-data-[narrow]/usage:flex-col group-data-[narrow]/usage:items-stretch",
          sheet && "flex-col items-stretch gap-2.5 pt-3",
        )}
      >
        {/* Always there, so that a change is read out. */}
        <div role="status" className="contents">
          {action !== "ready" && action !== "unavailable" && (
            <p
              className={cn(
                "flex min-w-0 flex-1 items-center gap-1.5 text-muted-foreground",
                sheet ? "flex-none justify-center text-sm leading-5" : "text-xs leading-4",
              )}
            >
              {action === "working" && <ThinkingDots className="size-3.5 shrink-0 overflow-visible" />}
              {action === "failed" && <CircleAlert className="size-3.5 shrink-0 text-(--kb-usage-mid)" />}
              <span className="min-w-0">{t(ACTION_TEXT[action])}</span>
            </p>
          )}
        </div>
        {/* Not `disabled`: pressing it must not drop the keyboard's focus. */}
        <Button
          type="button"
          variant="outline"
          size="sm"
          aria-disabled={off || undefined}
          onClick={off ? undefined : onCondense}
          className={cn("shrink-0 aria-disabled:cursor-default aria-disabled:opacity-50 aria-disabled:hover:border-input aria-disabled:hover:bg-transparent aria-disabled:hover:text-foreground aria-disabled:active:bg-none", sheet && "h-11 text-[15px]")}
        >
          {t("chat.condense.button")}
        </Button>
      </div>
    </div>
  );
}
