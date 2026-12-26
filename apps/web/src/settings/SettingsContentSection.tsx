import { useId } from "react";
import { useTranslation } from "react-i18next";
import { FRAME_SCRIPTS_POLICIES, type FrameScriptsPolicy } from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import { useContentSettings, useUpdateContentSettings } from "@/api/contentSettings";
import { toast } from "@/components/ui/toast";
import { SettingsGroup, SettingsPage } from "./SettingsLayout";
import "@/i18n/management-strings";

function errorMessage(t: (key: string, opts?: Record<string, unknown>) => string, err: unknown): string {
  if (err instanceof ApiFail) return t(`errors.${err.code}`, { defaultValue: t("errors.fallback") });
  return t("errors.fallback");
}

function ScriptsPolicyGroup({ stored }: { stored: FrameScriptsPolicy }) {
  const { t } = useTranslation();
  const update = useUpdateContentSettings();
  const labelId = useId();
  const name = useId();
  // Shows the pending choice only while saving, so a failed save falls back to the stored value.
  const shown = update.isPending ? update.variables : stored;

  function choose(value: FrameScriptsPolicy): void {
    if (update.isPending || value === stored) return;
    update.mutate(value, {
      onSuccess: () => toast({ title: t("admin.content.saved") }),
      onError: (err) => toast({ title: errorMessage(t, err), variant: "destructive" }),
    });
  }

  return (
    <SettingsGroup title={t("admin.content.framesGroup")}>
      <p id={labelId} className="text-sm font-medium">
        {t("admin.content.scriptsLabel")}
      </p>
      <div role="radiogroup" aria-labelledby={labelId} aria-busy={update.isPending} className="mt-2 space-y-1">
        {FRAME_SCRIPTS_POLICIES.map((value) => (
          <label key={value} className="flex cursor-pointer items-start gap-2 rounded-md px-2 py-1.5 hover:bg-accent/60">
            <input
              type="radio"
              name={name}
              value={value}
              className="mt-1"
              checked={shown === value}
              // The modal's focus trap treats any tabIndex 0 element as a tab stop, but Tab skips unchecked radios, so without this Tab never leaves the group.
              tabIndex={shown === value ? 0 : -1}
              aria-labelledby={`${name}-${value}-label`}
              aria-describedby={`${name}-${value}`}
              onChange={() => choose(value)}
            />
            <span className="flex flex-col">
              <span id={`${name}-${value}-label`} className="text-sm">
                {t(`admin.content.scripts.${value}.label`)}
              </span>
              <span id={`${name}-${value}`} className="text-xs text-muted-foreground">
                {t(`admin.content.scripts.${value}.description`)}
              </span>
            </span>
          </label>
        ))}
      </div>
    </SettingsGroup>
  );
}

export function SettingsContentSection() {
  const { t } = useTranslation();
  const query = useContentSettings();
  let body;
  if (query.isPending) {
    body = (
      <SettingsGroup>
        <p className="text-sm text-muted-foreground">{t("app.loading")}</p>
      </SettingsGroup>
    );
  } else if (query.data === undefined) {
    body = (
      <SettingsGroup>
        <p role="alert" className="text-sm text-destructive">
          {errorMessage(t, query.error)}
        </p>
      </SettingsGroup>
    );
  } else {
    body = <ScriptsPolicyGroup stored={query.data.frameScripts} />;
  }
  return <SettingsPage title={t("admin.content.title")}>{body}</SettingsPage>;
}
