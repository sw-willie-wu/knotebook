/** Not the live document: `<img onerror>` would fire and images would start loading. */
export function parseDetachedHtml(html: string): Document {
  return new DOMParser().parseFromString(html, "text/html");
}

/** HTML parsers turn an `<image>` start tag into `<img>`, so a text pre-check must look for both. */
export const IMAGE_TAG_RE = /<im(?:g|age)\b/i;
