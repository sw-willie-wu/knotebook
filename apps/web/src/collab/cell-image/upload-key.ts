// Not crypto.randomUUID: browsers only expose it in secure contexts, so it is missing on sites served over plain http.
export function newUploadKey(): string {
  const bytes = crypto.getRandomValues(new Uint8Array(16));
  return Array.from(bytes, (b) => b.toString(16).padStart(2, "0")).join("");
}
