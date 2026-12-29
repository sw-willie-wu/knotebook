import { useId, type ComponentType, type SVGProps } from "react";
import { useTranslation } from "react-i18next";
import { CHAT_WRITE_MODES, type ChatWriteChoice, type ChatWriteMode, type ChatWritingDto } from "@knotebook/shared";
import { chatShown, useChatStatus } from "@/api/ai-chat-status";
import { useUpdateChatPreferences, useUpdateChatWriting } from "@/api/chat-preferences";
import { useSession } from "@/auth/useSession";
import { Button } from "@/components/ui/button";
import { CircleAlert, Hand, Lock, Sliders, Zap } from "@/components/ui/icons-extra";
import { Select } from "@/components/ui/select";
import { Switch } from "@/components/ui/switch";
import { SettingsGroup, SettingsPage } from "./SettingsLayout";
import "@/i18n/management-strings";

const MODE_ICONS: Record<ChatWriteMode, ComponentType<SVGProps<SVGSVGElement>>> = { ask: Hand, auto: Zap, custom: Sliders };

function WritingChoice({
  label,
  value,
  disabled = false,
  onChange,
}: {
  label: string;
  value: ChatWriteChoice;
  disabled?: boolean;
  onChange: (value: ChatWriteChoice) => void;
}) {
  const { t } = useTranslation();
  const labelId = useId();
  return (
    <div className="flex items-center justify-between gap-3 py-2">
      <span id={labelId} className={disabled ? "text-sm text-muted-foreground" : "text-sm"}>
        {label}
      </span>
      <Select
        variant="field"
        className="w-32 shrink-0 pointer-coarse:w-36"
        aria-labelledby={labelId}
        value={value}
        disabled={disabled}
        onValueChange={(next) => onChange(next as ChatWriteChoice)}
        options={[
          { value: "ask", label: t("settings.chat.writing.askLabel") },
          { value: "auto", label: t("settings.chat.writing.autoLabel") },
        ]}
      />
    </div>
  );
}

function WritingSettings({ writing, userId }: { writing: ChatWritingDto; userId: string }) {
  const { t } = useTranslation();
  const { save, unsaved, failed, lastFailedId } = useUpdateChatWriting(userId);
  const groupsLocked = !writing.groupsAutomatic;
  const shownMode = unsaved.writeMode ?? writing.mode;
  const shownOwn = unsaved.newOwnNote ?? writing.newOwnNote;
  const shownGroup = unsaved.newGroupNote ?? writing.newGroupNote;
  const shownEditOwn = unsaved.editOwnNote ?? writing.editOwnNote;
  const shownEditShared = unsaved.editSharedNote ?? writing.editSharedNote;
  const othersSee = shownGroup === "auto" || shownEditShared === "auto";
  const caution = !groupsLocked && (shownMode === "auto" || (shownMode === "custom" && othersSee));
  const hints: Record<ChatWriteMode, string> = {
    ask: t("settings.chat.writing.ask"),
    auto: t(groupsLocked ? "settings.chat.writing.autoSiteOff" : "settings.chat.writing.auto"),
    custom: t("settings.chat.writing.custom"),
  };
  const labels: Record<ChatWriteMode, string> = {
    ask: t("settings.chat.writing.askLabel"),
    auto: t("settings.chat.writing.autoLabel"),
    custom: t("settings.chat.writing.customLabel"),
  };
  const cautionNote = (
    <p className="flex items-start gap-2 text-sm text-muted-foreground">
      <CircleAlert className="mt-0.5 size-4 shrink-0 text-amber-600" />
      {t("settings.chat.writing.caution")}
    </p>
  );

  return (
    <div className="space-y-3 pt-8">
      <div className="space-y-1">
        <h3 className="text-base font-semibold">{t("settings.chat.writing.title")}</h3>
        <p className="text-sm text-muted-foreground">{t("settings.chat.writing.description")}</p>
      </div>
      <div role="radiogroup" aria-label={t("settings.chat.writing.title")} className="space-y-2">
        {CHAT_WRITE_MODES.map((mode) => {
          const Icon = MODE_ICONS[mode];
          const hintId = `chat-writing-${mode}-hint`;
          const nameId = `chat-writing-${mode}-name`;
          return (
            <div key={mode} className="space-y-2">
              <label className="flex items-center gap-3 text-sm">
                <input
                  type="radio"
                  name="chat-write-mode"
                  className="size-4 shrink-0 accent-brand"
                  checked={shownMode === mode}
                  aria-labelledby={nameId}
                  aria-describedby={hintId}
                  onChange={() => save({ writeMode: mode })}
                />
                <Icon className="size-4 shrink-0 text-muted-foreground" />
                <span id={nameId} className="shrink-0 font-medium">
                  {labels[mode]}
                </span>
                <span id={hintId} className="text-muted-foreground">
                  {hints[mode]}
                </span>
              </label>
              {mode === "auto" && shownMode === "auto" && caution && <div className="pl-14">{cautionNote}</div>}
              {mode === "custom" && shownMode === "custom" && (
                <div className="ml-7 rounded-md border border-border px-3">
                  <div className="divide-y divide-border">
                    <WritingChoice
                      label={t("settings.chat.writing.ownNote")}
                      value={shownOwn}
                      onChange={(newOwnNote) => save({ newOwnNote })}
                    />
                    <WritingChoice
                      label={t("settings.chat.writing.editOwnNote")}
                      value={shownEditOwn}
                      onChange={(editOwnNote) => save({ editOwnNote })}
                    />
                    <WritingChoice
                      label={t("settings.chat.writing.groupNote")}
                      value={groupsLocked ? "ask" : shownGroup}
                      disabled={groupsLocked}
                      onChange={(newGroupNote) => save({ newGroupNote })}
                    />
                    <WritingChoice
                      label={t("settings.chat.writing.editSharedNote")}
                      value={groupsLocked ? "ask" : shownEditShared}
                      disabled={groupsLocked}
                      onChange={(editSharedNote) => save({ editSharedNote })}
                    />
                  </div>
                  {(groupsLocked || caution) && (
                    <div className="border-t border-border pb-3 pt-2">
                      {groupsLocked ? (
                        <p className="flex items-start gap-2 text-sm text-muted-foreground">
                          <Lock className="mt-0.5 size-4 shrink-0" />
                          {t("settings.chat.writing.locked")}
                        </p>
                      ) : (
                        cautionNote
                      )}
                    </div>
                  )}
                </div>
              )}
            </div>
          );
        })}
      </div>
      {failed && (
        // A new element for each failure: a screen reader reads an alert only when it appears.
        <p key={lastFailedId} role="alert" className="text-sm text-destructive">
          {t("settings.chat.failed")}
        </p>
      )}
    </div>
  );
}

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
      <div className="divide-y divide-border">
        <div className="space-y-1 pb-8 last:pb-0">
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
        {status.data.writing !== undefined && <WritingSettings writing={status.data.writing} userId={userId ?? ""} />}
      </div>
    );
  }

  return (
    <SettingsPage title={t("settings.chat.title")} description={t("settings.chat.description")}>
      <SettingsGroup>{renderBody()}</SettingsGroup>
    </SettingsPage>
  );
}
