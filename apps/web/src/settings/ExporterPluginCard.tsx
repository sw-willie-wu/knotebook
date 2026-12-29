import { useState } from "react";
import { useTranslation } from "react-i18next";
import { formatBytes, type ExporterConnection, type ExporterFormat, type ExporterStatusDto } from "@knotebook/shared";
import { useExporterStatus, useRecheckExporter } from "@/api/exporter";
import { Button } from "@/components/ui/button";
import { cn } from "@/lib/utils";
import { docsPageUrl } from "./about-links";
import { ExtractionRow, extractionErrorMessage } from "./ExtractionStatus";
import { SettingsGroup } from "./SettingsLayout";
import "@/i18n/management-strings";

const LINK_CLASS = "text-brand-on-soft underline-offset-4 hover:underline";

const STATUS_KEY = {
  not_configured: "admin.plugins.exporter.status.notConfigured",
  connected: "admin.plugins.exporter.status.connected",
  unreachable: "admin.plugins.exporter.status.unreachable",
  unauthorized: "admin.plugins.exporter.status.unauthorized",
  incompatible: "admin.plugins.exporter.status.incompatible",
} as const satisfies Record<ExporterConnection, string>;

const FORMAT_LABEL_KEY: Record<ExporterFormat, string> = {
  pdf: "note.export.pdf",
  docx: "note.export.docx",
  pptx: "note.export.pptx",
};

function ExporterConnectionBadge({ data }: { data: ExporterStatusDto }) {
  const { t } = useTranslation();
  if (data.status === "unreachable" && data.checkedAt === null) {
    return <span className="text-sm text-muted-foreground">{t("admin.plugins.exporter.status.notChecked")}</span>;
  }
  const problem = data.status !== "connected" && data.status !== "not_configured";
  return (
    <span className={cn("text-sm", problem ? "text-destructive" : data.status === "not_configured" ? "text-muted-foreground" : "font-medium")}>
      {t(STATUS_KEY[data.status])}
    </span>
  );
}

function useExporterSummary(data: ExporterStatusDto | undefined): string | undefined {
  const { t, i18n } = useTranslation();
  if (data === undefined) return undefined;
  const time = data.checkedAt === null ? null : new Date(data.checkedAt).toLocaleString(i18n.language, { dateStyle: "short", timeStyle: "short" });
  const sidecar = data.sidecar;
  const flavorLabel = sidecar
    ? t(`admin.plugins.exporter.flavor.${sidecar.flavor}`, { defaultValue: sidecar.flavor })
    : null;
  const image =
    sidecar === null || flavorLabel === null
      ? null
      : t(data.status === "connected" ? "admin.plugins.extraction.summary.image" : "admin.plugins.extraction.summary.imageLastSeen", {
          flavor: flavorLabel,
          release: sidecar.release,
        });
  if (image !== null && time !== null) return t("admin.plugins.extraction.summary.imageChecked", { image, time });
  if (image !== null) return image;
  if (time !== null) return t("admin.plugins.extraction.summary.checked", { time });
  return undefined;
}

export function ExporterPluginCard() {
  const { t } = useTranslation();
  const status = useExporterStatus();
  const recheck = useRecheckExporter();
  const [checkError, setCheckError] = useState<string | null>(null);
  const data = status.data;
  const summary = useExporterSummary(data);
  const title = t("admin.plugins.exporter.title");

  if (status.isPending) {
    return (
      <SettingsGroup labelledByTitle title={title}>
        <p className="text-sm text-muted-foreground">{t("app.loading")}</p>
      </SettingsGroup>
    );
  }

  if (data?.status === "not_configured") {
    return (
      <SettingsGroup labelledByTitle title={title} action={<ExporterConnectionBadge data={data} />}>
        <p className="text-sm text-muted-foreground">
          {t("admin.plugins.exporter.notConfigured")}{" "}
          <a href={docsPageUrl("self-hosting.md#document-export-optional")} target="_blank" rel="noreferrer" className={LINK_CLASS}>
            {t("admin.plugins.exporter.docsLink")}
          </a>
        </p>
      </SettingsGroup>
    );
  }

  const sidecar = data?.sidecar ?? null;
  const formatNames = sidecar?.formats.map((f) => t(FORMAT_LABEL_KEY[f])) ?? [];

  return (
    <SettingsGroup
      labelledByTitle
      title={title}
      description={summary}
      action={data === undefined ? undefined : <ExporterConnectionBadge data={data} />}
    >
      {data === undefined && (
        <p role="alert" className="pb-4 text-sm text-destructive">
          {extractionErrorMessage(t, status.error)}
        </p>
      )}
      {data !== undefined && (
        <div className="divide-y divide-border">
          <ExtractionRow title={t("admin.plugins.exporter.formats.title")}>
            <p className="text-sm text-muted-foreground">
              {formatNames.length > 0 ? formatNames.join(" · ") : t("admin.plugins.exporter.formats.none")}
            </p>
          </ExtractionRow>
          {sidecar !== null && (
            <ExtractionRow title={t("admin.plugins.exporter.limits.title")}>
              <p className="text-sm text-muted-foreground">
                {t("admin.plugins.exporter.limits.summary", {
                  size: formatBytes(sidecar.maxBodyBytes),
                  assets: sidecar.maxAssets,
                  concurrency: sidecar.maxConcurrency,
                  timeout: sidecar.timeoutSec,
                })}
              </p>
            </ExtractionRow>
          )}
          <ExtractionRow
            title={t("admin.plugins.exporter.recheck.title")}
            control={
              <Button
                type="button"
                variant="outline"
                size="sm"
                disabled={recheck.isPending}
                onClick={() => {
                  setCheckError(null);
                  recheck.mutate(undefined, {
                    onError: (err) => setCheckError(extractionErrorMessage(t, err)),
                  });
                }}
              >
                {recheck.isPending ? t("admin.plugins.exporter.recheck.checking") : t("admin.plugins.exporter.recheck.button")}
              </Button>
            }
          >
            <p className="text-sm text-muted-foreground">{t("admin.plugins.exporter.recheck.description")}</p>
            {checkError && (
              <p role="alert" className="text-sm text-destructive">
                {checkError}
              </p>
            )}
          </ExtractionRow>
        </div>
      )}
    </SettingsGroup>
  );
}
