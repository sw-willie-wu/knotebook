import { expect, type Page, type Request, type Response } from "@playwright/test";

export const bell = (page: Page) => page.getByTestId("notification-bell");
export const badge = (page: Page) => page.getByTestId("notification-badge");
export const isCountResponse = (res: Response) => res.url().endsWith("/api/notifications/unread-count") && res.status() === 200;
export const popover = (page: Page) => page.getByTestId("notifications-popover");

// Reloads and resolves once the notification socket exists, every count request issued before it appeared has been answered, and the
// page has been idle for 500 ms (so an on-connect refetch, when one is issued, has finished too). That refetch is not awaited on its
// own: when the socket opens while the first count is still in flight, the invalidation joins that request and issues no new one.
export async function reloadUntilSocketLive(page: Page): Promise<void> {
  let requests = 0;
  let responses = 0;
  const onRequest = (req: Request) => {
    if (req.url().endsWith("/api/notifications/unread-count")) requests += 1;
  };
  const onResponse = (res: Response) => {
    if (isCountResponse(res)) responses += 1;
  };
  page.on("request", onRequest);
  page.on("response", onResponse);
  try {
    const socket = page.waitForEvent("websocket", (ws) => ws.url().includes("/collab/notifications"));
    await page.reload();
    await socket;
    const issuedBeforeSocket = requests;
    await expect.poll(() => responses, { timeout: 20_000 }).toBeGreaterThanOrEqual(issuedBeforeSocket);
    await page.waitForLoadState("networkidle");
  } finally {
    page.off("request", onRequest);
    page.off("response", onResponse);
  }
}
