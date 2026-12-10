import "@/i18n/push-strings";
import { useEffect, useState } from "react";
import { useTranslation } from "react-i18next";
import { toPushLocale } from "@knotebook/shared";
import { Button } from "@/components/ui/button";
import { enablePush, loadPushRuntime, shouldShowPushPrompt } from "@/lib/push-enable";
import { cn } from "@/lib/utils";

type Runtime = Awaited<ReturnType<typeof loadPushRuntime>>;
interface CardProps {
  userId: string;
  layout?: "popover" | "sheet";
}

// The device helpers come from the runtime chunk: a static import here would put them in a chunk shared with the entry's preload map.
export function PushPromptCard(props: CardProps) {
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
  return runtime ? <Card runtime={runtime} {...props} /> : null;
}

function Card({ runtime, userId, layout = "popover" }: CardProps & { runtime: Runtime }) {
  const { readPushAnswered, readPushEnvironment, markPushAnswered, usePushSettings } = runtime;
  const { t, i18n } = useTranslation();
  const [env] = useState(readPushEnvironment);
  // A snapshot: granting changes Notification.permission mid-flight, and a failed attempt must keep the card on screen.
  const [permission] = useState<NotificationPermission>(() => (typeof Notification === "undefined" ? "denied" : Notification.permission));
  const [answered, setAnswered] = useState(() => readPushAnswered(userId));
  const [pending, setPending] = useState(false);
  const [failed, setFailed] = useState(false);

  const localOk = shouldShowPushPrompt({ env, permission, answered, available: true });
  const settings = usePushSettings(userId, localOk);
  if (!shouldShowPushPrompt({ env, permission, answered, available: settings.data?.available })) return null;

  function turnOn() {
    // Must be the first call: a user gesture is only valid for the permission prompt before the first await.
    const result = Notification.requestPermission();
    markPushAnswered(userId);
    setFailed(false);
    setPending(true);
    void enablePush(userId, toPushLocale(i18n.language), result)
      .then((outcome) => {
        setFailed(outcome === "failed");
        if (outcome !== "failed") setAnswered(true);
      })
      .catch(() => setFailed(true))
      .finally(() => setPending(false));
  }

  return (
    <div role="group" aria-label={t("push.prompt.question")} className={cn("space-y-2 border-b border-border bg-muted px-3 py-2", layout === "popover" && "-mx-1")}>
      <p className="text-sm font-medium">{t("push.prompt.question")}</p>
      {failed && (
        <p role="alert" className="text-xs text-destructive">
          {t("push.prompt.failed")}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={pending}
          onClick={() => {
            markPushAnswered(userId);
            setAnswered(true);
            setFailed(false);
          }}
        >
          {t("push.prompt.dismiss")}
        </Button>
        <Button type="button" variant="outline" size="sm" disabled={pending} onClick={turnOn}>
          {t("push.prompt.enable")}
        </Button>
      </div>
    </div>
  );
}
