export const EXTRACTOR_SECRET_MIN_LENGTH = 32;

export function parseExtractorEnv(url: string | undefined, secret: string | undefined): { url: URL; secret: string } | null {
  const rawUrl = url === "" ? undefined : url;
  const rawSecret = secret === "" ? undefined : secret;
  if (rawUrl === undefined && rawSecret === undefined) return null;
  if (rawUrl === undefined || rawSecret === undefined) {
    throw new Error("設定錯誤：EXTRACTOR_URL 與 EXTRACTOR_SECRET 必須同時設定，或同時不設定——只設定其中一個視為誤設");
  }
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("設定錯誤：EXTRACTOR_URL 必須是 http/https URL");
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
    throw new Error("設定錯誤：EXTRACTOR_URL 必須是 http/https URL");
  }
  // The client resolves `/v1/...` against this URL, so a path, query or credentials would be dropped silently.
  if (parsed.pathname !== "/" || parsed.search !== "" || parsed.hash !== "" || parsed.username !== "" || parsed.password !== "") {
    throw new Error("設定錯誤：EXTRACTOR_URL 只能是 scheme://host[:port]，不能帶路徑、查詢字串、#片段或帳號密碼");
  }
  if (rawSecret.length < EXTRACTOR_SECRET_MIN_LENGTH) {
    throw new Error(`設定錯誤：EXTRACTOR_SECRET 至少需要 ${EXTRACTOR_SECRET_MIN_LENGTH} 字元`);
  }
  // Node refuses non-Latin-1 header values, the sidecar compares ASCII only, and HTTP strips edge whitespace.
  if (!/^[\x21-\x7E]+$/.test(rawSecret)) {
    throw new Error("設定錯誤：EXTRACTOR_SECRET 只能包含可見的 ASCII 字元（不含空白），例如用 openssl rand -hex 32 產生");
  }
  return { url: parsed, secret: rawSecret };
}
