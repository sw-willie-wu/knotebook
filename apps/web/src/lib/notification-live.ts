import { useEffect } from "react";
import { useQueryClient } from "@tanstack/react-query";
import { ApiFail } from "@/api/client";
import { fetchNotificationCount, notificationsKey } from "@/api/notifications";
import { startNotificationSocket, type SessionProbe } from "./notification-socket";
import { loadPushRuntime, pushCapable } from "./push-entry";

async function probeSession(): Promise<SessionProbe> {
  try {
    await fetchNotificationCount();
    return "authenticated";
  } catch (err) {
    return err instanceof ApiFail && err.status === 401 ? "unauthorized" : "unreachable";
  }
}

/**
 * Mount once per signed-in shell: every bell reads the cache this keeps fresh. A message, a (re)connect and a window focus all just invalidate
 * the user's notification queries, so the badge refetches and an open list reloads.
 */
export function useNotificationLive(userId: string | undefined): void {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (userId === undefined || typeof WebSocket === "undefined") return;
    const refetch = () => {
      void queryClient.invalidateQueries({ queryKey: notificationsKey(userId) });
    };
    let detach: (() => void) | undefined;
    return startNotificationSocket({
      onMessage: refetch,
      onConnected: refetch,
      onFocus: refetch,
      onReady: (send) => {
        if (!pushCapable()) return;
        // Chained on the load so a socket that closes before the chunk arrives is detached right after it attaches.
        const attached = loadPushRuntime().then((runtime) => runtime.attachSocket(send, userId)).catch(() => () => {});
        detach = () => void attached.then((off) => off());
      },
      onClosed: () => detach?.(),
      probe: probeSession,
    });
  }, [userId, queryClient]);
}
