import { PUSH_VIEWING_TTL_MS } from "@knotebook/shared";

export interface ViewingLookup {
  isViewing(endpoint: string, userId: string): boolean;
}

export interface ViewingRegistry extends ViewingLookup {
  /** Keeps only the latest report per socket; a null endpoint removes the socket's entry. */
  report(socket: object, report: { userId: string; endpoint: string | null; viewing: boolean }): void;
  drop(socket: object): void;
}

interface Entry {
  userId: string;
  endpoint: string;
  viewing: boolean;
  at: number;
}

export function createViewingRegistry(opts: { ttlMs?: number; now?: () => number } = {}): ViewingRegistry {
  const ttlMs = opts.ttlMs ?? PUSH_VIEWING_TTL_MS;
  const now = opts.now ?? Date.now;
  const bySocket = new Map<object, Entry>();
  const byEndpoint = new Map<string, Set<object>>();

  function drop(socket: object): void {
    const entry = bySocket.get(socket);
    if (entry === undefined) return;
    bySocket.delete(socket);
    const sockets = byEndpoint.get(entry.endpoint);
    sockets?.delete(socket);
    if (sockets?.size === 0) byEndpoint.delete(entry.endpoint);
  }

  return {
    report(socket, report) {
      drop(socket);
      if (report.endpoint === null) return;
      bySocket.set(socket, { userId: report.userId, endpoint: report.endpoint, viewing: report.viewing, at: now() });
      const sockets = byEndpoint.get(report.endpoint);
      if (sockets === undefined) byEndpoint.set(report.endpoint, new Set([socket]));
      else sockets.add(socket);
    },
    drop,
    isViewing(endpoint, userId) {
      const at = now();
      for (const socket of byEndpoint.get(endpoint) ?? []) {
        const entry = bySocket.get(socket);
        // Another account's socket on the same endpoint says nothing about this recipient: their pushes still have to arrive.
        if (entry !== undefined && entry.viewing && entry.userId === userId && at - entry.at <= ttlMs) return true;
      }
      return false;
    },
  };
}
