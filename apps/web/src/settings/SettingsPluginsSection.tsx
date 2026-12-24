import { useTranslation } from "react-i18next";
import type { SiteLimitCategory } from "@knotebook/shared";
import { useExtractionStatus } from "@/api/extraction";
import { useSiteLimits } from "@/api/siteLimits";
import { ConnectionStatus, ExtractionRows, extractionErrorMessage, useExtractionSummary } from "./ExtractionStatus";
import { docsPageUrl } from "./about-links";
import { SettingsGroup, SettingsPage } from "./SettingsLayout";
import { categoryKeys, serverErrorMessage, SiteLimitsForm } from "./SettingsLimitsSection";
import "@/i18n/management-strings";

export const EXTRACTION_LIMIT_CATEGORY: SiteLimitCategory = "attachmentExtraction";

const LINK_CLASS = "text-brand-on-soft underline-offset-4 hover:underline";

function ExtractionLimits({ query }: { query: ReturnType<typeof useSiteLimits> }) {
  const { t } = useTranslation();
  if (query.isPending) return <p className="py-4 text-sm text-muted-foreground last:pb-0">{t("app.loading")}</p>;
  if (query.data === undefined) {
    return (
      <p role="alert" className="py-4 text-sm text-destructive last:pb-0">
        {serverErrorMessage(t, query.error)}
      </p>
    );
  }
  return (
    <div className="py-4 first:pt-0 last:pb-0">
      <SiteLimitsForm keys={categoryKeys(EXTRACTION_LIMIT_CATEGORY)} data={query.data} />
    </div>
  );
}

function ExtractionPlugin() {
  const { t } = useTranslation();
  const status = useExtractionStatus();
  // Called here, not in ExtractionLimits, so the request starts together with the status request.
  const limits = useSiteLimits();
  const data = status.data;
  const summary = useExtractionSummary(data);
  const title = t("admin.plugins.extraction.title");

  if (status.isPending) {
    return (
      <SettingsGroup labelledByTitle title={title}>
        <p className="text-sm text-muted-foreground">{t("app.loading")}</p>
      </SettingsGroup>
    );
  }
  if (data?.status === "not_configured") {
    return (
      <SettingsGroup labelledByTitle title={title} action={<ConnectionStatus data={data} />}>
        <p className="text-sm text-muted-foreground">
          {t("admin.plugins.extraction.notConfigured")}{" "}
          <a href={docsPageUrl("self-hosting.md#attachment-text-extraction-optional")} target="_blank" rel="noreferrer" className={LINK_CLASS}>
            {t("admin.plugins.extraction.docsLink")}
          </a>
        </p>
      </SettingsGroup>
    );
  }
  // Without a status the configured state is unknown; the limits still show, as they are ordinary settings.
  return (
    <SettingsGroup labelledByTitle title={title} description={summary} action={data === undefined ? undefined : <ConnectionStatus data={data} />}>
      {data === undefined && (
        <p role="alert" className="pb-4 text-sm text-destructive">
          {extractionErrorMessage(t, status.error)}
        </p>
      )}
      <div className="divide-y divide-border">
        {data !== undefined && <ExtractionRows data={data} />}
        <ExtractionLimits query={limits} />
      </div>
    </SettingsGroup>
  );
}

export function SettingsPluginsSection() {
  const { t } = useTranslation();
  return (
    <SettingsPage title={t("admin.plugins.title")} description={t("admin.plugins.description")}>
      <ExtractionPlugin />
    </SettingsPage>
  );
}
