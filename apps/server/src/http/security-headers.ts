import { createHash } from "node:crypto";
import { FRAME_HOST_PATH } from "@knotebook/shared";

// Hashes derive from the HTML actually sent, never hardcoded: index.html has a synchronous inline script (dark-mode first paint), and a CSP block would show as a white flash on every load with no test failing.

// ⚠ An attribute value containing ">" ends the match early, so the real script body goes unhashed and CSP blocks it (fails closed; e2e/tests/09-csp.spec.ts catches it). Don't add attributes containing ">" to index.html script tags.
const INLINE_SCRIPT = /<script(?![^>]*\ssrc=)[^>]*>([\s\S]*?)<\/script>/gi;

// Hash over LF-normalized text: the HTML parser converts CR/CRLF to LF before the browser hashes textContent. A CRLF checkout of index.html otherwise yields a script-src-elem violation.
export function inlineScriptHashes(html: string): string[] {
  return [...html.matchAll(INLINE_SCRIPT)].map((match) => {
    const source = match[1]!.replace(/\r\n?/g, "\n");
    return `'sha256-${createHash("sha256").update(source, "utf8").digest("base64")}'`;
  });
}

// The loose half is deliberate: external images and audio/video by URL are supported features a tighter CSP would silently break, and CSP can't tell a pasted image from an injected `themeCSS: url(…)`. Only a self-hosted image proxy would allow both.
const STATIC_DIRECTIVES: readonly (readonly [string, string])[] = [
  ["default-src", "'self'"],
  ["style-src", "'self' 'unsafe-inline'"],
  // Both http: and https: (apps/web/src/lib/media-url.ts allows both; plain-http LAN deployments would otherwise lose images).
  ["img-src", "'self' data: blob: http: https:"],
  // Uploaded audio/video plays from its same-origin URL; the client makes no blob: or data: previews, so neither is allowed.
  ["media-src", "'self' http: https:"],
  ["font-src", "'self' data:"],
  // Collab WebSocket is same-origin; AI providers are called server-side.
  ["connect-src", "'self'"],
  ["object-src", "'none'"],
  ["base-uri", "'self'"],
  ["frame-ancestors", "'none'"],
  ["form-action", "'self'"],
];

// The PDF preview frames every upload URL shape (apps/web/src/components/file-preview/file-preview-target.ts). Nothing under
// these paths may redirect: a same-origin redirect from an allowed path reopens every page of the origin to a frame.
export const FRAMED_PATHS = [FRAME_HOST_PATH, "/api/uploads/", "/api/public/notes/", "/api/trash/", "/api/space-items/"] as const;

// CSP host sources have no IPv6-literal form, and anything outside this pattern could inject sources or directives.
const FRAME_HOST_NAME = /^[a-z0-9.-]+(?::\d{1,5})?$/i;

// 'self' cannot carry a path, so origins are spelled out: PUBLIC_URL's, plus the address this request came to, since
// the iframe src is relative. request.protocol is never written as is: under TRUST_PROXY Fastify returns the last
// X-Forwarded-Proto entry unvalidated.
export function frameOriginsFor(request: { host: string; protocol: string }, publicUrl: URL): string[] {
  const origins = [publicUrl.origin];
  if (FRAME_HOST_NAME.test(request.host)) {
    origins.push(`${request.protocol === "https" ? "https" : "http"}://${request.host}`);
  }
  return [...new Set(origins)];
}

export function securityHeaders(html: string, frameOrigins: readonly string[]): Record<string, string> {
  const frameSources = [...new Set(frameOrigins)].flatMap((origin) => FRAMED_PATHS.map((framed) => `${origin}${framed}`));
  const directives = [
    `script-src ${["'self'", ...inlineScriptHashes(html)].join(" ")}`,
    ...STATIC_DIRECTIVES.map(([name, value]) => `${name} ${value}`),
    `frame-src ${frameSources.join(" ")}`,
  ];
  return {
    "content-security-policy": directives.join("; "),
    "x-content-type-options": "nosniff",
    // Keeps external hosts from seeing which note the reader is on.
    "referrer-policy": "no-referrer",
  };
}
