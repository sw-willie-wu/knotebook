export const EXPORTER_SECRET_MIN_LENGTH = 32;
const VISIBLE_ASCII_RE = /^[\x21-\x7E]+$/;

/**
 * Parses `EXPORTER_URL` and `EXPORTER_SECRET` from env. Both must be set together or both omitted
 * (empty string is treated as unset). URL must be a bare `http(s)://host[:port]` origin.
 */
export function parseExporterEnv(rawUrl: string | undefined, rawSecret: string | undefined): { url: URL; secret: string } | null {
  const urlStr = (rawUrl ?? "").trim();
  const secret = (rawSecret ?? "").trim();
  if (urlStr === "" && secret === "") return null;
  if (urlStr === "" || secret === "") {
    throw new Error("EXPORTER_URL and EXPORTER_SECRET must both be set when enabling the document exporter.");
  }
  let parsed: URL;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error("EXPORTER_URL must be a valid http:// or https:// URL.");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("EXPORTER_URL must use http:// or https://.");
  }
  if (parsed.username !== "" || parsed.password !== "" || parsed.search !== "" || parsed.hash !== "" || (parsed.pathname !== "/" && parsed.pathname !== "")) {
    throw new Error("EXPORTER_URL must be a bare origin (no path, query, hash, or credentials).");
  }
  if (secret.length < EXPORTER_SECRET_MIN_LENGTH || !VISIBLE_ASCII_RE.test(secret)) {
    throw new Error(`EXPORTER_SECRET must be at least ${EXPORTER_SECRET_MIN_LENGTH} visible ASCII characters with no whitespace.`);
  }
  return { url: new URL(parsed.origin), secret };
}
