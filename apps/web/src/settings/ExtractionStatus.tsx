import { useId, useRef, useState, type ReactNode } from "react";
import { useTranslation } from "react-i18next";
import type { TFunction } from "i18next";
import type { ExtractionStatusDto, ExtractorConnection } from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import { useRerecognize, useUpdateExtractionSettings } from "@/api/extraction";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import "@/i18n/management-strings";

const STATUS_KEY = {
  not_configured: "admin.plugins.extraction.status.notConfigured",
  connected: "admin.plugins.extraction.status.connected",
  unreachable: "admin.plugins.extraction.status.unreachable",
  unauthorized: "admin.plugins.extraction.status.unauthorized",
  incompatible: "admin.plugins.extraction.status.incompatible",
} as const satisfies Record<ExtractorConnection, string>;

type ActionError = { source: "ocr" | "rerecognize"; message: string } | null;

export function extractionErrorMessage(t: TFunction, err: unknown): string {
  if (err instanceof ApiFail) return t(`errors.${err.code}`, { defaultValue: t("errors.fallback") });
  return t("errors.fallback");
}

export function ConnectionStatus({ data }: { data: ExtractionStatusDto }) {
  const { t } = useTranslation();
  // Before the first health check the server reports `unreachable` with no time; nothing has failed yet.
  if (data.status === "unreachable" && data.checkedAt === null) {
    return <span className="text-sm text-muted-foreground">{t("admin.plugins.extraction.status.notChecked")}</span>;
  }
  const problem = data.status !== "connected" && data.status !== "not_configured";
  return (
    <span className={cn("text-sm", problem ? "text-destructive" : data.status === "not_configured" ? "text-muted-foreground" : "font-medium")}>
      {t(STATUS_KEY[data.status])}
    </span>
  );
}

export function useExtractionSummary(data: ExtractionStatusDto | undefined): string | undefined {
  const { t, i18n } = useTranslation();
  if (data === undefined) return undefined;
  const time = data.checkedAt === null ? null : new Date(data.checkedAt).toLocaleString(i18n.language, { dateStyle: "short", timeStyle: "short" });
  // The image is what the last good health check reported, so it may be stale while the extractor is down.
  const image =
    data.sidecar === null
      ? null
      : t(data.status === "connected" ? "admin.plugins.extraction.summary.image" : "admin.plugins.extraction.summary.imageLastSeen", {
          flavor: t(`admin.plugins.extraction.flavor.${data.sidecar.flavor}`),
          release: data.sidecar.release,
        });
  if (image !== null && time !== null) return t("admin.plugins.extraction.summary.imageChecked", { image, time });
  if (image !== null) return image;
  if (time !== null) return t("admin.plugins.extraction.summary.checked", { time });
  return undefined;
}

/** Same layout as the site limit rows, so the extraction rows and the limit rows read as one list. */
export function ExtractionRow({ title, children, control }: { title: string; children?: ReactNode; control?: ReactNode }) {
  const titleId = useId();
  return (
    <div role="group" aria-labelledby={titleId} className="space-y-1.5 py-4 first:pt-0 last:pb-0">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
        <div className="min-w-0 flex-1 space-y-0.5">
          <p id={titleId} className="text-sm font-medium">
            {title}
          </p>
          {children}
        </div>
        {control !== undefined && <div className="flex shrink-0 items-center">{control}</div>}
      </div>
    </div>
  );
}

function ErrorAlert({ error, source }: { error: ActionError; source: NonNullable<ActionError>["source"] }) {
  if (error === null || error.source !== source) return null;
  return (
    <p role="alert" className="text-sm text-destructive">
      {error.message}
    </p>
  );
}

function ProgressRow({ counts }: { counts: ExtractionStatusDto["counts"] }) {
  const { t } = useTranslation();
  const items = [
    t("admin.plugins.extraction.progress.pending", { number: counts.pending }),
    t("admin.plugins.extraction.progress.done", { number: counts.done }),
    t("admin.plugins.extraction.progress.partial", { number: counts.partial }),
    t("admin.plugins.extraction.progress.failed", { number: counts.failed }),
    t("admin.plugins.extraction.progress.unsupported", { number: counts.unsupported }),
  ];
  return (
    <ExtractionRow title={t("admin.plugins.extraction.progress.title")}>
      <ul className="flex flex-wrap gap-x-4 gap-y-0.5 text-sm text-muted-foreground">
        {items.map((text) => (
          <li key={text}>{text}</li>
        ))}
      </ul>
      <p className="text-xs text-muted-foreground">{t("admin.plugins.extraction.progress.scope")}</p>
    </ExtractionRow>
  );
}

function OcrRow({ data, error, setError }: { data: ExtractionStatusDto; error: ActionError; setError: (error: ActionError) => void }) {
  const { t } = useTranslation();
  const update = useUpdateExtractionSettings();
  const descriptionId = useId();
  const noteId = useId();
  // The image of a disconnected extractor may be stale (it could be being swapped for the OCR image), so only a
  // connected image without OCR blocks turning OCR on; a stored "on" can always be turned off.
  const noOcrImage = data.status === "connected" && data.sidecar !== null && !data.sidecar.ocr;
  const stored = data.ocrMode === "sidecar";
  const note = noOcrImage
    ? t(stored ? "admin.plugins.extraction.ocr.noOcrImageOn" : "admin.plugins.extraction.ocr.noOcrImage")
    : data.ocrMode === "model"
      ? t("admin.plugins.extraction.ocr.other")
      : data.status !== "connected"
        ? t("admin.plugins.extraction.ocr.notConnected")
        : null;
  // `isPending` lands only after the mutation's next notification, so two presses in one tick would both send.
  const saving = useRef(false);

  async function change(on: boolean): Promise<void> {
    if (saving.current) return;
    saving.current = true;
    setError(null);
    try {
      await update.mutateAsync({ ocrMode: on ? "sidecar" : "off" });
    } catch (err) {
      setError({ source: "ocr", message: extractionErrorMessage(t, err) });
    } finally {
      saving.current = false;
    }
  }

  return (
    <ExtractionRow
      title={t("admin.plugins.extraction.ocr.title")}
      control={
        // `aria-disabled` rather than `disabled` while saving: disabling the focused button drops keyboard focus to the page.
        <Switch
          aria-label={t("admin.plugins.extraction.ocr.title")}
          aria-describedby={note === null ? descriptionId : `${descriptionId} ${noteId}`}
          aria-disabled={update.isPending || undefined}
          className="aria-disabled:cursor-wait aria-disabled:opacity-50"
          checked={stored}
          disabled={noOcrImage && !stored}
          onCheckedChange={(on) => void change(on)}
        />
      }
    >
      <p id={descriptionId} className="text-sm text-muted-foreground">
        {t("admin.plugins.extraction.ocr.description")}
      </p>
      {note !== null && (
        <p id={noteId} className="text-xs text-muted-foreground">
          {note}
        </p>
      )}
      <ErrorAlert error={error} source="ocr" />
    </ExtractionRow>
  );
}

function RerecognizeRow({ data, error, setError }: { data: ExtractionStatusDto; error: ActionError; setError: (error: ActionError) => void }) {
  const { t } = useTranslation();
  const rerecognize = useRerecognize();
  const [confirmOpen, setConfirmOpen] = useState(false);
  // The disabled state lands only after the mutation's next notification, so two clicks in one tick would both send.
  const sending = useRef(false);
  const eligibleId = useId();
  const queuedId = useId();
  const reasonId = useId();
  const hintId = useId();
  const { eligible, queued } = data.rerecognize;
  const ocrUsable = data.effectiveOcr === "sidecar";

  async function send(): Promise<void> {
    if (sending.current) return;
    sending.current = true;
    setError(null);
    try {
      const result = await rerecognize.mutateAsync();
      toast({
        title:
          result.queued > 0
            ? t("admin.plugins.extraction.rerecognize.queuedResult", { count: result.queued })
            : t("admin.plugins.extraction.rerecognize.nothingQueued"),
      });
    } catch (err) {
      setError({ source: "rerecognize", message: extractionErrorMessage(t, err) });
    } finally {
      sending.current = false;
      setConfirmOpen(false);
    }
  }

  const describedBy = [eligibleId, queued > 0 ? queuedId : null, ocrUsable ? null : reasonId, hintId].filter((id) => id !== null).join(" ");
  return (
    <ExtractionRow
      title={t("admin.plugins.extraction.rerecognize.title")}
      control={
        <ConfirmDialog
          open={confirmOpen}
          onOpenChange={setConfirmOpen}
          title={t("admin.plugins.extraction.rerecognize.confirmTitle")}
          description={t("admin.plugins.extraction.rerecognize.confirmBody", { count: eligible })}
          confirmLabel={t("admin.plugins.extraction.rerecognize.confirm")}
          pending={rerecognize.isPending}
          onConfirm={() => void send()}
          trigger={
            <Button type="button" variant="outline" disabled={!ocrUsable || eligible === 0 || rerecognize.isPending} aria-describedby={describedBy}>
              {t("admin.plugins.extraction.rerecognize.button")}
            </Button>
          }
        />
      }
    >
      <p id={eligibleId} className="text-sm text-muted-foreground">
        {t("admin.plugins.extraction.rerecognize.eligible", { count: eligible })}
      </p>
      {queued > 0 && (
        <p id={queuedId} className="text-sm text-muted-foreground">
          {t("admin.plugins.extraction.rerecognize.queued", { number: queued })}
        </p>
      )}
      {!ocrUsable && (
        <p id={reasonId} className="text-xs text-muted-foreground">
          {t("admin.plugins.extraction.rerecognize.needsOcr")}
        </p>
      )}
      <p id={hintId} className="text-xs text-muted-foreground">
        {t("admin.plugins.extraction.rerecognize.hint")}
      </p>
      <ErrorAlert error={error} source="rerecognize" />
    </ExtractionRow>
  );
}

export function ExtractionRows({ data }: { data: ExtractionStatusDto }) {
  const [error, setError] = useState<ActionError>(null);
  return (
    <>
      <ProgressRow counts={data.counts} />
      <OcrRow data={data} error={error} setError={setError} />
      <RerecognizeRow data={data} error={error} setError={setError} />
    </>
  );
}
