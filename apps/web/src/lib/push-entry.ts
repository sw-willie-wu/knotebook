import { useEffect } from "react";
import { useNavigate } from "react-router";
import { PUSH_SW_OPEN_MESSAGE } from "@knotebook/shared";

export function pushCapable(): boolean {
  return window.isSecureContext && "serviceWorker" in navigator;
}

export const loadPushRuntime = () => import("./push-runtime");

export function useNotificationClickNavigation(): void {
  const navigate = useNavigate();
  useEffect(() => {
    let sw: ServiceWorkerContainer | undefined;
    try {
      sw = navigator.serviceWorker;
    } catch {
      return;
    }
    if (!sw) return;
    const onMessage = ({ data }: MessageEvent) => {
      if (data?.type === PUSH_SW_OPEN_MESSAGE && typeof data.url === "string" && /^\/(?![\/\\\x00-\x20])/.test(data.url)) navigate(data.url);
    };
    sw.addEventListener("message", onMessage);
    return () => sw.removeEventListener("message", onMessage);
  }, [navigate]);
}
