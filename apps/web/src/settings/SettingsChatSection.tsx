import { useTranslation } from "react-i18next";
import { chatShown, useChatStatus } from "@/api/ai-chat-status";
import { useUpdateChatPreferences } from "@/api/chat-preferences";
import { useSession } from "@/auth/useSession";
import { Button } from "@/components/ui/button";
import { Switch } from "@/components/ui/switch";
import { SettingsGroup, SettingsPage } from "./SettingsLayout";
import "@/i18n/management-strings";

export function SettingsChatSection() {
  const { t } = useTranslation();
  // The settings tree is outside the chat holder.
  const userId = useSession().user?.id ?? null;
  const status = useChatStatus(userId);
  const update = useUpdateChatPreferences(userId ?? "");

  function renderBody() {
    if (status.data === undefined) {
      if (!status.isError) return <p className="text-sm text-muted-foreground">{t("app.loading")}</p>;
      return (
        <div role="alert" className="flex flex-col items-start gap-3">
          <p className="text-sm text-muted-foreground">{t("errors.fallback")}</p>
          <Button type="button" variant="outline" size="sm" onClick={() => void status.refetch()}>
            {t("app.retry")}
          </Button>
        </div>
      );
    }
    if (!status.data.enabled) return <p className="text-sm text-muted-foreground">{t("settings.chat.off")}</p>;
    if (!chatShown(status.data)) return <p className="text-sm text-muted-foreground">{t("settings.chat.unavailable")}</p>;
    return (
      <div className="space-y-1">
        <div className="flex items-center gap-3">
          <Switch
            id="chat-references-only"
            aria-describedby="chat-references-only-hint"
            checked={update.isPending ? update.variables.referencesOnlyByDefault : status.data.referencesOnlyByDefault === true}
            disabled={update.isPending}
            onCheckedChange={(referencesOnlyByDefault) => update.mutate({ referencesOnlyByDefault })}
          />
          <label htmlFor="chat-references-only" className="text-sm font-medium">
            {t("settings.chat.referencesOnly")}
          </label>
        </div>
        <p id="chat-references-only-hint" className="text-sm text-muted-foreground">
          {t("settings.chat.referencesOnlyHint")}
        </p>
        {update.isError && (
          <p role="alert" className="text-sm text-destructive">
            {t("settings.chat.failed")}
          </p>
        )}
      </div>
    );
  }

  return (
    <SettingsPage title={t("settings.chat.title")} description={t("settings.chat.description")}>
      <SettingsGroup>{renderBody()}</SettingsGroup>
    </SettingsPage>
  );
}
