import { useId, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import { SITE_LIMITS, siteLimitDef, type SiteLimitItemDto, type SiteLimitKey } from "@knotebook/shared";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { formatApiValue, formatMib, fromInput, toInput } from "./site-limit-format";
import "@/i18n/management-strings";

/** Keys with a "consequences of lowering" note (copy at `admin.limits.consequences.<key>`). */
const CONSEQUENCE_KEYS: ReadonlySet<SiteLimitKey> = new Set(["parseTimeoutMs", "parseWorkerMemoryMb", "parseQueueWaitMs"]);

type Risk = "disk" | "proxy" | "restart" | "temp" | "load" | "runaway" | "modelCost" | "packing" | "archive" | "extractorDisk" | "extractorTime" | "extractorQueue";

/** In API units. These rows never show the registry maximum: it is far above any value worth aiming for (exceptions: `REAL_MAXIMUM_KEYS`). */
export const RECOMMENDED: Partial<Record<SiteLimitKey, { min: number; max: number; risks: readonly Risk[] }>> = {
  uploadMaxMib: { min: 10, max: 1_024, risks: ["disk", "proxy", "restart", "temp"] },
  uploadMediaMaxMib: { min: 100, max: 1_024, risks: ["disk", "proxy", "restart", "temp"] },
  extractFileMaxMib: { min: 16, max: 1_024, risks: ["extractorDisk", "extractorTime", "extractorQueue"] },
  rateTokenRead: { min: 30, max: 3_000, risks: ["load", "runaway"] },
  rateTokenWrite: { min: 6, max: 600, risks: ["load", "runaway"] },
  rateContentRead: { min: 12, max: 1_200, risks: ["load", "runaway"] },
  rateEdit: { min: 3, max: 300, risks: ["load", "runaway"] },
  rateSearch: { min: 6, max: 600, risks: ["load", "runaway"] },
  rateUpload: { min: 12, max: 1_200, risks: ["disk", "runaway"] },
  rateAi: { min: 3, max: 300, risks: ["modelCost"] },
  rateTransferExport: { min: 1, max: 100, risks: ["load", "runaway"] },
  rateTransferWrite: { min: 3, max: 300, risks: ["load", "runaway"] },
  rateExtractionRetry: { min: 3, max: 300, risks: ["extractorQueue"] },
  rateAiChat: { min: 32, max: 1_200, risks: ["modelCost"] },
  rateAiChatAutoNotes: { min: 1, max: 200, risks: ["runaway"] },
  rateAiChatAutoEdits: { min: 1, max: 600, risks: ["runaway"] },
  exportMaxNotes: { min: 100, max: 10_000, risks: ["packing", "archive"] },
};

/** Rows with a recommended range whose maximum is a real bound (the extractor can't read every PDF above 4 GiB), so the error for an out-of-range value names it. */
export const REAL_MAXIMUM_KEYS: ReadonlySet<SiteLimitKey> = new Set(["extractFileMaxMib"]);

/** Change-log entries may carry keys that are no longer in the registry. */
export function isSiteLimitKey(key: string): key is SiteLimitKey {
  return Object.prototype.hasOwnProperty.call(SITE_LIMITS, key);
}

const CHAT_UNITS: Partial<Record<SiteLimitKey, "steps" | "reads" | "characters" | "notes" | "conversations" | "messages" | "items">> = {
  rateAiChat: "steps",
  rateAiChatAutoNotes: "notes",
  rateAiChatAutoEdits: "notes",
  aiChatMaxSteps: "steps",
  aiChatMaxToolCalls: "reads",
  aiChatQuestionChars: "characters",
  aiChatStepTextChars: "characters",
  aiChatHistoryChars: "characters",
  aiChatAnsweringPerUser: "conversations",
  aiChatToolResultChars: "characters",
  aiChatListChars: "characters",
  aiChatReferencesListChars: "characters",
  aiChatSearchLimit: "notes",
  aiChatListNotesLimit: "notes",
  aiChatConversationsPerUser: "conversations",
  aiChatMessagesPerConversation: "messages",
  aiChatReferencesPerConversation: "items",
};

/** Unit names shown without a number (e.g. beside an empty input) use the plural form. */
const UNIT_PLURAL_COUNT = 2;

export function inputUnitLabel(t: TFunction, key: SiteLimitKey, count: number = UNIT_PLURAL_COUNT): string {
  if (key === "parseWorkers") return t("admin.limits.units.workers", { count });
  if (key === "exportMaxNotes") return t("admin.limits.units.notes", { count });
  if (key === "exportConcurrency" || key === "exportPerUser" || key === "exportQueueMax") return t("admin.limits.units.downloads", { count });
  if (key === "apiTokensPerUser") return t("admin.limits.units.tokens", { count });
  if (key === "extractMaxPages") return t("admin.limits.units.pages", { count });
  if (key === "extractTextMaxChars") return t("admin.limits.units.characters", { count });
  const chatUnit = CHAT_UNITS[key];
  if (chatUnit !== undefined) return t(`admin.limits.units.${chatUnit}`, { count });
  return t(`admin.limits.units.${siteLimitDef(key).input.unit}`, { count });
}

export function apiUnitLabel(t: TFunction, key: SiteLimitKey, count: number = UNIT_PLURAL_COUNT): string {
  const unit = siteLimitDef(key).unit;
  if (unit === "count") return inputUnitLabel(t, key, count);
  return t(`admin.limits.units.${unit}`, { count });
}

export function limitValueText(t: TFunction, key: SiteLimitKey, apiValue: number): string {
  const n = toInput(key, apiValue);
  if (n === null) return formatApiValue(key, apiValue, apiUnitLabel(t, key, apiValue));
  return `${n} ${inputUnitLabel(t, key, n)}`;
}

export function recommendedValueText(t: TFunction, key: SiteLimitKey, apiValue: number, withUnit = true): string {
  // Always with its unit: a range can start in MiB and end in GiB.
  if (siteLimitDef(key).unit === "mib") return formatMib(apiValue);
  return withUnit ? limitValueText(t, key, apiValue) : String(apiValue);
}

function outOfPageRange(key: SiteLimitKey, apiValue: number): boolean {
  const def = siteLimitDef(key);
  return apiValue < def.min || apiValue > def.max;
}

/** True when aligned to the input scale, including env values outside the page's range (which get an extra note). */
function shownInInputUnits(item: SiteLimitItemDto): boolean {
  return toInput(item.key, item.value) !== null;
}

/** Auto items start empty (the placeholder shows the auto value); others get the effective value in input units, or the raw API-unit text when unaligned. */
export function initialDraft(t: TFunction, item: SiteLimitItemDto): string {
  if (item.source === "auto") return "";
  if (!shownInInputUnits(item)) return formatApiValue(item.key, item.value, apiUnitLabel(t, item.key, item.value));
  return String(toInput(item.key, item.value));
}

function unitCount(text: string, placeholder: string | undefined): number {
  for (const candidate of [text.trim(), placeholder ?? ""]) {
    if (/^\d+$/.test(candidate)) return Number(candidate);
  }
  return UNIT_PLURAL_COUNT;
}

function windowText(t: TFunction, windowMs: number): string {
  const HOUR = 3_600_000;
  if (windowMs % HOUR === 0) return t("admin.limits.window.hours", { count: windowMs / HOUR });
  return t("admin.limits.window.minutes", { count: windowMs / 60_000 });
}

function hintText(t: TFunction, key: SiteLimitKey): string {
  const def = siteLimitDef(key);
  const recommended = RECOMMENDED[key];
  if (recommended !== undefined) {
    const values = {
      default: recommendedValueText(t, key, def.default as number),
      min: recommendedValueText(t, key, recommended.min, false),
      max: recommendedValueText(t, key, recommended.max),
    };
    if (def.windowMs !== undefined) return t("admin.limits.recommended.hintWindow", { ...values, window: windowText(t, def.windowMs) });
    return t("admin.limits.recommended.hint", values);
  }
  const values = {
    default: def.default === "auto" ? t("admin.limits.defaultAuto") : limitValueText(t, key, def.default),
    min: String(toInput(key, def.min) ?? def.min),
    max: limitValueText(t, key, def.max),
  };
  if (def.windowMs !== undefined) return t("admin.limits.defaultAndRangeWindow", { ...values, window: windowText(t, def.windowMs) });
  return t("admin.limits.defaultAndRange", values);
}

/** A limit from outside the registry, in API units; `note` shows while the row's value is above it. */
export interface SiteLimitCap {
  value: number;
  note: ReactNode;
}

export interface SiteLimitRowProps {
  item: SiteLimitItemDto;
  draft: string;
  onDraft(text: string): void;
  onReset(): void;
  disabled: boolean;
  error?: string | null;
  cap?: SiteLimitCap;
}

export function SiteLimitRow({ item, draft, onDraft, onReset, disabled, error, cap }: SiteLimitRowProps) {
  const { t } = useTranslation();
  const baseId = useId();
  const labelId = `${baseId}-label`;
  const inputId = `${baseId}-input`;
  const hintId = `${baseId}-hint`;
  const errorId = `${baseId}-error`;
  const autoId = `${baseId}-auto`;
  const descriptionId = `${baseId}-description`;
  const consequenceId = `${baseId}-consequence`;
  const recommendedId = `${baseId}-recommended`;
  const capId = `${baseId}-cap`;
  const { key } = item;
  const def = siteLimitDef(key);
  const autoCapable = def.default === "auto";
  const locked = item.source === "env";
  const value = locked ? initialDraft(t, item) : draft;
  const showUnit = !locked || shownInInputUnits(item);
  // No placeholder when the auto value isn't aligned to the input scale (API-unit text won't fit); the raw value is in the "auto: ..." line below.
  const autoInInputUnits = item.source === "auto" && item.autoValue !== undefined ? toInput(key, item.autoValue) : null;
  const placeholder = autoInInputUnits === null ? undefined : String(autoInInputUnits);

  const notes: string[] = [];
  if (locked) {
    notes.push(t("admin.limits.status.lockedByEnv", { env: def.env ?? "" }));
    if (outOfPageRange(key, item.value)) notes.push(t("admin.limits.status.outOfRange"));
    if (item.stored !== null) notes.push(t("admin.limits.status.storedNotApplied", { value: limitValueText(t, key, item.stored) }));
  } else if (item.storedIgnored && item.stored !== null) {
    notes.push(t("admin.limits.status.storedIgnored", { value: limitValueText(t, key, item.stored) }));
  }

  let autoLabel: string | null = null;
  if (item.source === "auto" && item.autoValue !== undefined) {
    autoLabel =
      key === "parseWorkers"
        ? t("admin.limits.status.auto", {
            value: item.autoValue,
            source: t(item.autoSource === "memory" ? "admin.limits.status.autoSourceMemory" : "admin.limits.status.autoSourceCpu"),
          })
        : t("admin.limits.status.autoPlain", { value: limitValueText(t, key, item.autoValue) });
  }

  // The draft when it parses, else the saved value, so the size, the warning and the cap note follow typing.
  const recommended = RECOMMENDED[key];
  let current = item.value;
  if (!locked) {
    const parsed = fromInput(key, draft);
    if (parsed.ok) current = parsed.value;
  }
  const aboveRecommended = recommended !== undefined && current > recommended.max;
  const aboveCap = cap !== undefined && current > cap.value;
  const showSize = recommended !== undefined && def.unit === "mib";

  const noteId = (index: number) => `${baseId}-note-${index}`;
  const describedBy = [
    descriptionId,
    hintId,
    ...(CONSEQUENCE_KEYS.has(key) ? [consequenceId] : []),
    ...(autoLabel !== null ? [autoId] : []),
    ...(showSize || aboveRecommended ? [recommendedId] : []),
    ...(aboveCap ? [capId] : []),
    ...notes.map((_, index) => noteId(index)),
    ...(error ? [errorId] : []),
  ].join(" ");

  return (
    <div role="group" aria-labelledby={labelId} data-limit-key={key} className="space-y-1.5 py-4 first:pt-0 last:pb-0">
      <div className="grid grid-cols-[minmax(0,1fr)_auto] gap-x-6 gap-y-0.5">
        <label id={labelId} htmlFor={inputId} className="text-sm font-medium">
          {t(`admin.limits.items.${key}.label`)}
        </label>
        <p id={descriptionId} className="col-span-2 row-start-2 text-sm text-muted-foreground sm:col-span-1">
          {t(`admin.limits.items.${key}.description`)}
        </p>
        <div className="col-start-2 row-start-1 flex items-center gap-2 self-start sm:row-span-2">
          <Input
            id={inputId}
            inputMode="numeric"
            value={value}
            placeholder={placeholder}
            disabled={disabled || locked}
            aria-invalid={error ? true : undefined}
            aria-describedby={describedBy}
            onChange={(event) => onDraft(event.target.value)}
            className={showUnit ? "w-28" : "w-40"}
          />
          {showUnit && <span className="min-w-16 text-sm text-muted-foreground">{inputUnitLabel(t, key, unitCount(value, placeholder))}</span>}
        </div>
      </div>
      <p id={hintId} className="text-xs text-muted-foreground">
        {hintText(t, key)}
      </p>
      {CONSEQUENCE_KEYS.has(key) && (
        <p id={consequenceId} className="text-xs text-muted-foreground">
          {t(`admin.limits.consequences.${key}`)}
        </p>
      )}
      {(showSize || aboveRecommended) && (
        <div id={recommendedId} className="space-y-1 text-xs text-muted-foreground">
          {showSize && <p>{t("admin.limits.recommended.current", { size: formatMib(current) })}</p>}
          {aboveRecommended && (
            <>
              <p className="font-medium text-foreground">{t("admin.limits.recommended.riskTitle", { size: recommendedValueText(t, key, recommended.max) })}</p>
              <ul className="list-disc space-y-0.5 pl-5">
                {recommended.risks.map((risk) => (
                  <li key={risk}>{t(`admin.limits.recommended.risk.${risk}`)}</li>
                ))}
              </ul>
            </>
          )}
        </div>
      )}
      {aboveCap && (
        <p id={capId} className="text-xs text-muted-foreground">
          {cap.note}
        </p>
      )}
      {autoLabel !== null && (
        <p id={autoId} className="text-xs text-muted-foreground">
          {autoLabel}
        </p>
      )}
      {item.source === "admin" && (
        <div className="flex flex-wrap items-center gap-3">
          <span className="rounded-md border border-border px-1.5 py-0.5 text-xs text-muted-foreground">{t("admin.limits.status.adjusted")}</span>
          <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={onReset}>
            {t(autoCapable ? "admin.limits.actions.resetAuto" : "admin.limits.actions.resetDefault")}
          </Button>
        </div>
      )}
      {notes.map((note, index) => (
        <p key={note} id={noteId(index)} className="text-xs text-muted-foreground">
          {note}
        </p>
      ))}
      {error && (
        <p id={errorId} role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </div>
  );
}
