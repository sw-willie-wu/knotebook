import { isTinyImage, UPLOAD_TYPES } from "@knotebook/shared";
import { precheckUpload } from "@/uploads/precheck";
import { IMAGE_TAG_RE, parseDetachedHtml } from "./detached-html";
import { imageDataUrlMime } from "./schema";

const LOCAL_SCHEMES = new Set(["file:", "blob:"]);

function schemeOf(src: string, base: string): string {
  try {
    return new URL(src, base).protocol;
  } catch {
    return "";
  }
}

// Not `decodeURIComponent`: `%89` and other bytes that aren't UTF-8 would throw or change; a binary image stays as written.
function percentDecodeToBytes(payload: string): Uint8Array<ArrayBuffer> {
  const out: number[] = [];
  const encoder = new TextEncoder();
  for (let i = 0; i < payload.length; i += 1) {
    if (payload[i] === "%") {
      const hex = payload.slice(i + 1, i + 3);
      if (!/^[0-9a-f]{2}$/i.test(hex)) throw new URIError("malformed percent escape");
      out.push(parseInt(hex, 16));
      i += 2;
    } else {
      const codePoint = payload.codePointAt(i)!;
      const char = String.fromCodePoint(codePoint);
      out.push(...encoder.encode(char));
      i += char.length - 1;
    }
  }
  return Uint8Array.from(out);
}

function decodeDataUrl(src: string, mime: string, index: number): File | null {
  const comma = src.indexOf(",");
  if (comma < 0) return null;
  const payload = src.slice(comma + 1);
  let bytes: Uint8Array<ArrayBuffer>;
  try {
    if (/;base64\s*$/i.test(src.slice(0, comma))) {
      bytes = Uint8Array.from(atob(payload.replace(/\s+/g, "")), (char) => char.charCodeAt(0));
    } else {
      bytes = percentDecodeToBytes(payload);
    }
  } catch {
    return null;
  }
  const ext = UPLOAD_TYPES[mime]?.exts[0];
  const file = new File([bytes], ext ? `pasted-image-${index}.${ext}` : `pasted-image-${index}`, { type: mime });
  const checked = precheckUpload(file, { roomBytes: undefined });
  // A file over a limit still gets its block, where the upload's own check names the limit.
  return checked.ok || checked.reason === "tooLarge" ? file : null;
}

export interface PreparedImages {
  html: string;
  /** In document order; each one's `<img>` is left with an empty `src`. */
  files: File[];
  dropped: number;
}

/**
 * `file:` and `blob:` images are removed: they point into the copying computer or page and would save a dead block with
 * a local path. With `decodeDataImages`, `data:` images become files to upload into the blocks their emptied `<img>`
 * parses to; one that can't (malformed, refused by the upload rules, inside a table cell) is removed.
 */
export function prepareImagesInHtml(html: string, base: string, { decodeDataImages }: { decodeDataImages: boolean }): PreparedImages {
  const unchanged: PreparedImages = { html, files: [], dropped: 0 };
  if (!IMAGE_TAG_RE.test(html)) return unchanged;
  const body = parseDetachedHtml(html).body;
  const files: File[] = [];
  const placeholders = new Set<Element>();
  let dropped = 0;
  let changed = false;
  for (const img of Array.from(body.querySelectorAll("img"))) {
    const src = (img.getAttribute("src") ?? "").trim();
    if (LOCAL_SCHEMES.has(schemeOf(src, base))) {
      img.remove();
      dropped += 1;
      changed = true;
      continue;
    }
    const mime = imageDataUrlMime(src);
    if (mime === null || !decodeDataImages) continue;
    changed = true;
    if (isTinyImage(img)) {
      img.remove();
      continue;
    }
    // A cell keeps only images whose address it can store (`markCellImagesInHtml`): an upload would have no place there.
    const file = img.closest("td, th") ? null : decodeDataUrl(src, mime, files.length + 1);
    if (!file) {
      img.remove();
      dropped += 1;
      continue;
    }
    img.setAttribute("src", "");
    img.removeAttribute("srcset");
    files.push(file);
    placeholders.add(img);
  }
  // Uploads are matched to the new empty image blocks by order: an image that was already empty would shift them.
  if (files.length > 0) {
    for (const img of Array.from(body.querySelectorAll("img"))) {
      if (!placeholders.has(img) && (img.getAttribute("src") ?? "").trim() === "") img.remove();
    }
  }
  return changed ? { html: body.innerHTML, files, dropped } : unchanged;
}

interface ImageBlockLike {
  id: string;
  type: string;
  props?: Record<string, unknown>;
  children?: ImageBlockLike[];
}

export interface PastedImageEditor {
  document: ImageBlockLike[];
  uploadFile?: (file: File, blockId?: string) => Promise<unknown>;
  removeBlocks?: (blocks: string[]) => unknown;
}

// Document order: a block before its children, as the pasted `<img>` elements came.
function emptyImageIds(blocks: ImageBlockLike[]): string[] {
  const ids: string[] = [];
  const stack = [...blocks].reverse();
  while (stack.length > 0) {
    const block = stack.pop()!;
    if (block.type === "image" && (block.props?.url ?? "") === "") ids.push(block.id);
    if (Array.isArray(block.children)) stack.push(...[...block.children].reverse());
  }
  return ids;
}

// Fail closed: a parse error must not let a `data:`, `file:` or `blob:` image through, so every `<img>` goes (and every `<image>`, which parses as one).
function withoutAnyImages(html: string): { html: string; dropped: number } {
  let dropped = 0;
  const stripped = html.replace(/<im(?:g|age)\b(?:[^>"']|"[^"]*"|'[^']*')*>/gi, () => {
    dropped += 1;
    return "";
  });
  return { html: stripped, dropped };
}

/**
 * Empty image blocks that existed before the paste are excluded by id rather than "every block that is new", because
 * pasting into an empty paragraph can keep that paragraph's id for the first block.
 */
export function createPastedImages(editor: PastedImageEditor, base: string) {
  const files: File[] = [];
  let dropped = 0;
  let emptyBefore: Set<string> | null = null;
  let snapshotFailed = false;

  return {
    prepare(html: string): string {
      let prepared: PreparedImages;
      try {
        prepared = prepareImagesInHtml(html, base, { decodeDataImages: true });
      } catch {
        prepared = { ...withoutAnyImages(html), files: [] };
      }
      dropped += prepared.dropped;
      if (prepared.files.length > 0 && emptyBefore === null && !snapshotFailed) {
        try {
          emptyBefore = new Set(emptyImageIds(editor.document));
        } catch {
          snapshotFailed = true;
        }
      }
      files.push(...prepared.files);
      return prepared.html;
    },
    finish(): number {
      if (files.length === 0) return dropped;
      let targets: string[] = [];
      try {
        if (emptyBefore !== null) {
          const before = emptyBefore;
          targets = emptyImageIds(editor.document).filter((id) => !before.has(id));
        }
      } catch {
        targets = [];
      }
      if (editor.uploadFile && targets.length === files.length) {
        targets.forEach((id, i) => void editor.uploadFile!(files[i]!, id));
        return dropped;
      }
      // Which image went where is unknown (a table cell drops images while parsing): leave no block waiting for an upload.
      try {
        if (targets.length > 0) editor.removeBlocks?.(targets);
      } catch {
        // The paste itself succeeded; an empty image block left behind is harmless.
      }
      return dropped + files.length;
    },
  };
}

export function withoutLocalImages(html: string, base: string, onDropped: () => void): string {
  let prepared: { html: string; dropped: number };
  try {
    prepared = prepareImagesInHtml(html, base, { decodeDataImages: false });
  } catch {
    prepared = withoutAnyImages(html);
  }
  if (prepared.dropped > 0) onDropped();
  return prepared.html;
}

/**
 * The note size guard rejects a paste or drop after its images were counted, in the same task: waiting for the task to
 * end keeps a rejected transfer, which inserted nothing and has its own message, from also saying images were left out.
 */
export function createImagesDroppedNotice(show: () => void): { dropped: () => void; rejected: () => void } {
  let dropped = false;
  let rejected = false;
  let pending = false;
  const settle = (): void => {
    if (pending) return;
    pending = true;
    queueMicrotask(() => {
      if (dropped && !rejected) show();
      dropped = false;
      rejected = false;
      pending = false;
    });
  };
  return {
    dropped() {
      dropped = true;
      settle();
    },
    rejected() {
      rejected = true;
      settle();
    },
  };
}
