import { PUSH_REQUEST_TIMEOUT_MS } from "./constants.js";

export interface PushRequest {
  endpoint: string;
  method: string;
  headers: Record<string, string>;
  body: Buffer;
}

export type PushTransport = (req: PushRequest) => Promise<{ status: number }>;

export const fetchTransport: PushTransport = async req => {
  const res = await fetch(req.endpoint, {
    method: req.method,
    headers: req.headers,
    body: new Uint8Array(req.body),
    signal: AbortSignal.timeout(PUSH_REQUEST_TIMEOUT_MS),
    // The endpoint passed the host allowlist; following a redirect would send the encrypted body somewhere that did not.
    redirect: "manual",
  });
  await res.body?.cancel();
  return { status: res.status };
};

export const noNetworkTransport: PushTransport = () => Promise.resolve({ status: 201 });

export interface PushDelivery {
  endpoint: string;
  notificationIds: string[];
  outcome: "sent" | "viewing" | "gone" | "failed";
}

export interface PushDeliveryLog {
  add(d: PushDelivery): void;
  list(endpoint?: string): PushDelivery[];
}

const DELIVERY_LOG_MAX = 500;

export function createPushDeliveryLog(): PushDeliveryLog {
  const items: PushDelivery[] = [];
  return {
    add(d) {
      items.push(d);
      if (items.length > DELIVERY_LOG_MAX) items.shift();
    },
    list(endpoint) {
      return items.filter(d => endpoint === undefined || d.endpoint === endpoint);
    },
  };
}
