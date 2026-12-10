import type { AppConfig } from "../config.js";
import type { Db } from "../db/index.js";
import { isAllowedPushEndpoint } from "./endpoint.js";
import { loadOrCreateVapidKeys } from "./vapid.js";

export interface PushServiceDeps {
  db: Db;
  config: Pick<AppConfig, "publicUrl">;
  endpointAllowed?: (endpoint: string) => boolean;
}

export interface PushService {
  endpointAllowed(endpoint: string): boolean;
  publicKey(): Promise<string>;
}

export function createPushService(deps: PushServiceDeps): PushService {
  // loadOrCreateVapidKeys generates a pair and writes on every call, so it runs once per process.
  let keys: ReturnType<typeof loadOrCreateVapidKeys> | null = null;
  return {
    endpointAllowed: deps.endpointAllowed ?? isAllowedPushEndpoint,
    async publicKey() {
      keys ??= loadOrCreateVapidKeys(deps.db);
      try {
        return (await keys).publicKey;
      } catch (err) {
        keys = null;
        throw err;
      }
    },
  };
}
