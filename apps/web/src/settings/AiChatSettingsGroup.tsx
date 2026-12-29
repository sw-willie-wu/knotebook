import { useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import type { AiChatSettingsDto } from "@knotebook/shared";
import { useAdminAiChatSettings, usePatchAiChatSettings } from "@/api/adminAi";
import { ApiFail } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Switch } from "@/components/ui/switch";
import { toast } from "@/components/ui/toast";
import { SettingsGroup } from "./SettingsLayout";
import { errorMessage } from "./ai-error-message";
import "@/i18n/management-strings";

const RETENTION_MIN = 1;
const RETENTION_MAX = 3650;

function parseDays(text: string): number | null {
  const trimmed = text.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const n = Number(trimmed);
  return n >= RETENTION_MIN && n <= RETENTION_MAX ? n : null;
}

function RetentionForm({ current }: { current: number | null }) {
  const { t } = useTranslation();
  const patch = usePatchAiChatSettings();
  const [forever, setForever] = useState<boolean | null>(null);
  const [days, setDays] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const foreverShown = forever ?? current === null;
  const daysShown = days ?? (current === null ? "" : String(current));
  const parsed = parseDays(daysShown);
  const next = foreverShown ? null : parsed;
  const valid = foreverShown || parsed !== null;
  const changed = next !== current;

  async function handleSubmit(event: FormEvent<HTMLFormElement>): Promise<void> {
    event.preventDefault();
    if (!valid || !changed) return;
    setError(null);
    try {
      await patch.mutateAsync({ retentionDays: next });
      setForever(null);
      setDays(null);
      toast({ title: t("settings.ai.chat.retentionSaved") });
    } catch (err) {
      // A 400 carries the server's own range message, so the page never states a limit the server doesn't.
      setError(err instanceof ApiFail && err.status === 400 ? err.message : errorMessage(t, err));
    }
  }

  return (
    <form onSubmit={(event) => void handleSubmit(event)} className="space-y-3">
      <div className="flex flex-wrap items-end gap-3">
        <div className="space-y-1">
          <label htmlFor="ai-chat-retention-days" className="text-sm font-medium">
            {t("settings.ai.chat.retention")}
          </label>
          <Input
            id="ai-chat-retention-days"
            inputMode="numeric"
            value={daysShown}
            disabled={foreverShown}
            onChange={(event) => {
              setDays(event.target.value);
              setError(null);
            }}
            className="w-32"
          />
        </div>
        <div className="flex items-center gap-2 pb-2">
          <Checkbox
            id="ai-chat-retention-forever"
            checked={foreverShown}
            onCheckedChange={(value) => {
              setForever(value === true);
              setError(null);
            }}
          />
          <label htmlFor="ai-chat-retention-forever" className="text-sm">
            {t("settings.ai.chat.forever")}
          </label>
        </div>
        <Button type="submit" variant="outline" disabled={!valid || !changed || patch.isPending}>
          {t("settings.ai.chat.save")}
        </Button>
      </div>
      <p className="text-xs text-muted-foreground">{t("settings.ai.chat.retentionHelp")}</p>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
    </form>
  );
}

export function AiChatSettingsGroup() {
  const { t } = useTranslation();
  const query = useAdminAiChatSettings();
  const patch = usePatchAiChatSettings();
  const title = t("settings.ai.chat.title");

  async function handleToggle(change: Partial<AiChatSettingsDto>): Promise<void> {
    try {
      await patch.mutateAsync(change);
    } catch (err) {
      toast({ title: errorMessage(t, err), variant: "destructive" });
    }
  }

  if (query.isPending) {
    return (
      <SettingsGroup labelledByTitle title={title}>
        <p className="text-sm text-muted-foreground">{t("app.loading")}</p>
      </SettingsGroup>
    );
  }
  if (query.isError || !query.data) {
    return (
      <SettingsGroup labelledByTitle title={title}>
        <p role="alert" className="text-sm text-destructive">
          {errorMessage(t, query.error)}
        </p>
      </SettingsGroup>
    );
  }
  return (
    <SettingsGroup labelledByTitle title={title}>
      <div className="space-y-4">
        <div className="space-y-2">
          <div className="flex items-center gap-3">
            <Switch
              id="ai-chat-enabled"
              checked={query.data.enabled}
              onCheckedChange={(checked) => void handleToggle({ enabled: checked })}
              disabled={patch.isPending}
            />
            <label htmlFor="ai-chat-enabled" className="text-sm font-medium">
              {t("settings.ai.chat.enabled")}
            </label>
          </div>
          <p className="text-sm text-muted-foreground">{t("settings.ai.chat.dataFlow")}</p>
        </div>
        {query.data.autoGroupWrites !== undefined && (
          <div className="space-y-2">
            <div className="flex items-center gap-3">
              <Switch
                id="ai-chat-auto-group"
                aria-describedby="ai-chat-auto-group-help"
                checked={query.data.autoGroupWrites}
                onCheckedChange={(autoGroupWrites) => void handleToggle({ autoGroupWrites })}
                disabled={patch.isPending}
              />
              <label htmlFor="ai-chat-auto-group" className="text-sm font-medium">
                {t("settings.ai.chat.autoGroup")}
              </label>
            </div>
            <div id="ai-chat-auto-group-help" className="space-y-1 text-sm text-muted-foreground">
              <p>{t("settings.ai.chat.autoGroupHelp")}</p>
              <p>{t("settings.ai.chat.autoGroupCaution")}</p>
            </div>
          </div>
        )}
        <RetentionForm current={query.data.retentionDays} />
      </div>
    </SettingsGroup>
  );
}
