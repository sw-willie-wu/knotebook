// isSafeMediaUrl allows relative URLs (own uploads) and "" (BlockNote's "no file yet" placeholder); embeds don't
// (isAllowedEmbedUrl("") is false, pinned by the web's media-url.test.ts). data:, javascript:, file: and blob: are always blocked.

export const BLOCKED_MEDIA_URL = "about:blank";
function resolvesToHttp(raw: string, base?: string): boolean {
  let parsed: URL;
  try { parsed = new URL(raw, base); } catch { return false; }
  return parsed.protocol === "http:" || parsed.protocol === "https:";
}
export function isAllowedEmbedUrl(raw: string): boolean { return resolvesToHttp(raw, undefined); }
// `base` is required (shared has no window); a wrong one turns relative /api/uploads/<id> into about:blank.
// Web wraps these with window.location.href (apps/web/src/lib/media-url.ts); the server passes the jsdom URL (PUBLIC_URL origin).
export function isSafeMediaUrl(raw: string, base: string): boolean { return raw === "" ? true : resolvesToHttp(raw, base); }
export function safeMediaUrl(raw: string, base: string): string { return isSafeMediaUrl(raw, base) ? raw : BLOCKED_MEDIA_URL; }
