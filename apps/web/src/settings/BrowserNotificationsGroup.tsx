import { useCallback, useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toPushLocale } from "@knotebook/shared";
import { Switch } from "@/components/ui/switch";
import { SettingsGroup } from "./SettingsLayout";

const loadPushRuntime = () => import("@/lib/push-runtime");
type Runtime = Awaited<ReturnType<typeof loadPushRuntime>>;

// The device helpers come from the runtime chunk: a static import here would put them in a chunk shared with the entry's preload map.
export function BrowserNotificationsGroup({ userId }: { userId: string }) {
  const [runtime, setRuntime] = useState<Runtime | null>(null);
  useEffect(() => {
    let live = true;
    loadPushRuntime().then(
      (loaded) => live && setRuntime(loaded),
      () => {},
    );
    return () => {
      live = false;
    };
  }, []);
  return runtime ? <Group runtime={runtime} userId={userId} /> : null;
}

function Group({ runtime, userId }: { runtime: Runtime; userId: string }) {
  const {
    readPushEnabled,
    readPushEnvironment,
    readPushDeviceState,
    pushToggleState,
    usePushSettings,
    useUpdatePushSettings,
    markPushAnswered,
    enablePush,
    disablePush,
  } = runtime;
  const { t, i18n } = useTranslation();
  const [env] = useState(readPushEnvironment);
  const [device, setDevice] = useState<{ permission: NotificationPermission; hasSubscription: boolean; enabledLocal: boolean } | null>(null);
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);
  const settings = usePushSettings(userId);
  const updateSettings = useUpdatePushSettings(userId);

  const refresh = useCallback(async () => {
    const state = await readPushDeviceState();
    setDevice({ ...state, enabledLocal: readPushEnabled(userId) });
  }, [readPushDeviceState, readPushEnabled, userId]);

  useEffect(() => {
    void refresh();
    const onChange = () => void refresh();
    window.addEventListener("focus", onChange);
    document.addEventListener("visibilitychange", onChange);
    return () => {
      window.removeEventListener("focus", onChange);
      document.removeEventListener("visibilitychange", onChange);
    };
  }, [refresh]);

  const loading = device === null || settings.isPending;
  const available = settings.data?.available ?? false;
  const toggle = pushToggleState({
    env,
    available: loading ? true : available,
    permission: device?.permission ?? "default",
    enabledLocal: device?.enabledLocal ?? false,
    hasSubscription: device?.hasSubscription ?? false,
  });

  function onCheckedChange(next: boolean) {
    setFailed(false);
    if (!next) {
      setPending(true);
      disablePush(userId, toPushLocale(i18n.language))
        .catch(() => setFailed(true))
        .finally(() => {
          setPending(false);
          void refresh();
        });
      return;
    }
    // Must be the first call: a user gesture is only valid for the permission prompt before the first await.
    const permission = Notification.permission === "default" ? Notification.requestPermission() : Promise.resolve(Notification.permission);
    markPushAnswered(userId);
    setPending(true);
    enablePush(userId, toPushLocale(i18n.language), permission)
      .then((outcome) => setFailed(outcome === "failed"))
      .catch(() => setFailed(true))
      .finally(() => {
        setPending(false);
        void refresh();
      });
  }

  return (
    <SettingsGroup title={t("push.settings.title")} description={t("push.settings.description")}>
      <div className="space-y-4">
        <div className="space-y-1">
          <div className="flex items-center gap-3">
            <Switch
              id="browser-notifications"
              checked={toggle.checked}
              disabled={loading || toggle.disabled || pending}
              onCheckedChange={onCheckedChange}
            />
            <label htmlFor="browser-notifications" className="text-sm font-medium">
              {t("push.settings.switch")}
            </label>
          </div>
          {toggle.reason !== null && !loading && <p className="text-sm text-muted-foreground">{t(`push.settings.${toggle.reason}`)}</p>}
          {failed && (
            <p role="alert" className="text-sm text-destructive">
              {t("push.settings.failed")}
            </p>
          )}
        </div>
        {settings.data?.available === true && (
          <div className="space-y-1">
            <div className="flex items-center gap-3">
              <Switch
                id="browser-notifications-agents"
                checked={settings.data.agentNotifications}
                disabled={updateSettings.isPending}
                onCheckedChange={(value) => updateSettings.mutate({ agentNotifications: value })}
              />
              <label htmlFor="browser-notifications-agents" className="text-sm font-medium">
                {t("push.settings.agentSwitch")}
              </label>
            </div>
            <p className="text-sm text-muted-foreground">{t("push.settings.agentDescription")}</p>
            {updateSettings.isError && (
              <p role="alert" className="text-sm text-destructive">
                {t("push.settings.failed")}
              </p>
            )}
          </div>
        )}
      </div>
    </SettingsGroup>
  );
}
