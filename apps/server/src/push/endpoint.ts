import { PUSH_ENDPOINT_MAX_LENGTH } from "@knotebook/shared";

// Browsers hand out these hosts only; accepting any other would let a subscriber point server-side requests at an arbitrary host.
export const PUSH_SERVICE_HOSTS: readonly { host: string; subdomains: boolean }[] = [
  { host: "fcm.googleapis.com", subdomains: false },
  { host: "push.services.mozilla.com", subdomains: true },
  { host: "push.apple.com", subdomains: true },
  // Edge delivers through WNS.
  { host: "notify.windows.com", subdomains: true },
];

export function isAllowedPushEndpoint(raw: string): boolean {
  if (raw.length > PUSH_ENDPOINT_MAX_LENGTH) return false;
  let url: URL;
  try {
    url = new URL(raw);
  } catch {
    return false;
  }
  if (url.protocol !== "https:" || url.username !== "" || url.password !== "" || url.port !== "") return false;
  return PUSH_SERVICE_HOSTS.some(({ host, subdomains }) => subdomains ? url.hostname.endsWith(`.${host}`) : url.hostname === host);
}
