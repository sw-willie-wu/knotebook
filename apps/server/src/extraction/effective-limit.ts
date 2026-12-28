import type { SiteLimits } from "../site-limits/store.js";
import type { HealthSnapshot } from "./health.js";

const MIB = 1_048_576;
const SEND_BYTES_PER_SECOND = 10 * MIB;
const ABANDON_GRACE_MS = 60_000;

export function effectiveMaxBytes(siteLimits: Pick<SiteLimits, "get">, health: Pick<HealthSnapshot, "maxBodyBytes">): number {
  return Math.min(siteLimits.get("extractFileMaxMib") * MIB, health.maxBodyBytes ?? Infinity);
}

/** The extractor's clock starts only once it has the whole file, so the time to send it comes on top of the time limit. */
export function sendAllowanceMs(size: number): number {
  return Math.ceil((size / SEND_BYTES_PER_SECOND) * 1000);
}

/** A claim older than this is taken to belong to a process that died, so it must be longer than any request may take. */
export function abandonAfterMs(siteLimits: Pick<SiteLimits, "get">, health: Pick<HealthSnapshot, "maxBodyBytes">): number {
  return siteLimits.get("extractTimeoutMs") + ABANDON_GRACE_MS + sendAllowanceMs(effectiveMaxBytes(siteLimits, health));
}
