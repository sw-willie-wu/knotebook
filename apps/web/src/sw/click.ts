export interface ClientInfo {
  url: string;
  focused: boolean;
  visibilityState: string;
}

/** The payload's `data` is attacker-shaped as far as this code can tell: only a same-origin path survives. */
export function clickUrl(data: unknown): string {
  const url = typeof data === "object" && data !== null ? (data as { url?: unknown }).url : undefined;
  return typeof url === "string" && url.startsWith("/") && !url.startsWith("//") ? url : "/";
}

export function pickClient(clients: readonly ClientInfo[], origin: string): number | null {
  const same: number[] = [];
  clients.forEach((c, i) => {
    try {
      if (new URL(c.url).origin === origin) same.push(i);
    } catch {
      // An unparseable url is not ours.
    }
  });
  return same.find((i) => clients[i]!.focused) ?? same.find((i) => clients[i]!.visibilityState === "visible") ?? same[0] ?? null;
}
