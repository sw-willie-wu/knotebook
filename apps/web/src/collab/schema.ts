import { BlockNoteSchema, defaultBlockSpecs, defaultInlineContentSpecs } from "@blocknote/core";
import {
  columnBlockSpec,
  columnListBlockSpec,
  createKnotebookCodeBlockSpec,
  uploadCategoryOfName,
  UPLOAD_TYPES,
  withGuardedExternalHTML,
  withKnowledgeProps,
  withMediaHtmlParse,
  withoutKnowledgeInExternalHTML,
  type UploadKind,
} from "@knotebook/shared";
import { CODE_BLOCK_OPTIONS } from "@/lib/code-highlight";
import { frameSpec } from "@/components/frame/spec";
import { mathSpec } from "@/components/math/spec";
import { mermaidSpec } from "@/components/mermaid/spec";
import { wikilinkSpec } from "@/components/wikilink/spec";
import { inlineImageSpec } from "./cell-image/spec";
import { withCodeBlockCopyButton } from "./code-block-copy";
import { withCaseInsensitiveCodeHighlight } from "./code-block-highlight";
import { withColumnsLayout } from "./columns/layout-extension";
import { parseDetachedHtml } from "./detached-html";
import { withUploadStatus } from "./upload-block-status";

// Media data URLs must never reach block props: BlockNote turns pasted images into data URLs
// when there is no `uploadFile`, and that base64 would bloat the Y.Doc, `note_states` and backups.
// Accepted files go through `uploadFile` (never base64); image data URLs in pasted HTML are decoded
// and uploaded by the paste handler (`pasted-images.ts`); `classifyMediaTransfer` blocks the rest.

/**
 * #43: file-type blocks' `toExternalHTML` (clipboard copy, drag `text/html`, markdown export)
 * reads the raw `props.url` (`@blocknote/core` 0.52.1: `el.src = props.url` / `a.href = props.url`),
 * which the render-side `safeMediaUrl` hook on `resolveFileUrl` doesn't cover; a tainted block
 * copied into another app would carry `javascript:` hrefs out.
 * `withGuardedExternalHTML` (in shared, also used by the headless schema) swaps only `props.url`
 * for `safeMediaUrl`.
 *
 * Relies on three things, each pinned by a test: the exporter reads the spec from the editor's
 * schema (`schema.test.ts` #43 end-to-end group); the editor receives `noteSchema` itself (`NoteEditor.test.ts`); the file-type blocks
 * are exactly audio/file/image/video (`meta.fileBlockAccept` parity test). A red one after a BlockNote
 * upgrade means one of these changed.
 *
 * The private `blocknote/html` clipboard format still carries the raw `data-url`; only BlockNote
 * can read it and pasting back hits the render guard, so it is left alone.
 */

/**
 * `BlockNoteSchema.create` treats `inlineContentSpecs` as a full override: dropping the
 * `...defaultInlineContentSpecs` spread silently breaks `text`/`link` (even basic typing) with no type error.
 */
/**
 * The block a dropped or pasted file becomes, and the panel's `accept`: BlockNote matches the browser's type or the
 * extension against each spec's list in turn and falls back to `file`. Image keeps `image/*` (images are judged by content).
 * The server still decides the kind, and the block is converted when its answer differs.
 */
function acceptedFor(kind: Exclude<UploadKind, "image">): string[] {
  const accept = new Set<string>();
  for (const [mime, info] of Object.entries(UPLOAD_TYPES)) {
    if (info.kind !== kind) continue;
    accept.add(mime);
    for (const ext of info.exts) accept.add(`.${ext}`);
  }
  return [...accept];
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- BlockNote generic triple; repo convention (as in shared note-schema-config.ts)
function withFileBlockAccept<Spec extends { implementation: { meta?: any } }>(spec: Spec, fileBlockAccept: string[]): Spec {
  return { ...spec, implementation: { ...spec.implementation, meta: { ...spec.implementation.meta, fileBlockAccept } } };
}

export const noteSchema = BlockNoteSchema.create({
  blockSpecs: {
    ...defaultBlockSpecs,
    heading: withoutKnowledgeInExternalHTML(withKnowledgeProps(defaultBlockSpecs.heading)),
    audio: withUploadStatus(withFileBlockAccept(withMediaHtmlParse(withGuardedExternalHTML(defaultBlockSpecs.audio, window.location.href)), acceptedFor("audio"))),
    file: withUploadStatus(withFileBlockAccept(withMediaHtmlParse(withGuardedExternalHTML(defaultBlockSpecs.file, window.location.href)), acceptedFor("file"))),
    image: withUploadStatus(withGuardedExternalHTML(defaultBlockSpecs.image, window.location.href)),
    video: withUploadStatus(withFileBlockAccept(withMediaHtmlParse(withGuardedExternalHTML(defaultBlockSpecs.video, window.location.href)), acceptedFor("video"))),
    // `createReactBlockSpec` returns a factory (unlike `createReactInlineContentSpec`), so the call parentheses are required.
    mermaid: mermaidSpec(),
    math: mathSpec(),
    frame: frameSpec(),
    // #96: `defaultBlockSpecs.codeBlock` is created with no options (no languages, no highlighter);
    // they are sealed in the spec closure with no editor-level option (checked on 0.52.1), so this is the only wiring point.
    // #590: `createKnotebookCodeBlockSpec` normalizes parsed/typed fence names and dropdown selection; `withCaseInsensitiveCodeHighlight` handles pre-existing mixed-case blocks too.
    codeBlock: withCodeBlockCopyButton(withCaseInsensitiveCodeHighlight(createKnotebookCodeBlockSpec(CODE_BLOCK_OPTIONS))),
    // Applied only to web's schema; returns a new object so shared's spec (used by the headless schema) is unchanged.
    columnList: withColumnsLayout(columnListBlockSpec),
    column: columnBlockSpec,
  },
  inlineContentSpecs: { ...defaultInlineContentSpecs, wikilink: wikilinkSpec, inlineImage: inlineImageSpec },
});

export type NoteSchema = typeof noteSchema;

/**
 * Only image/video/audio families: the text "data:" in ordinary prose must not be blocked. The
 * prefix matches plain-text pastes and `src="data:…"` inside HTML fragments.
 */
const MEDIA_DATA_URL_RE = /(?:^|[\s"'(=])data:(?:image|video|audio)\/[a-z0-9.+-]+[;,]/i;

export function containsMediaDataUrl(text: string | null | undefined): boolean {
  return typeof text === "string" && MEDIA_DATA_URL_RE.test(text);
}

const IMAGE_DATA_URL_RE = /^\s*data:(image\/[a-z0-9.+-]+)[;,]/i;

export function imageDataUrlMime(src: string | null | undefined): string | null {
  const match = typeof src === "string" ? IMAGE_DATA_URL_RE.exec(src) : null;
  return match ? match[1]!.toLowerCase() : null;
}

/** Text a reader would see, with images and their `alt` ignored; whitespace and zero-width characters don't count. */
export function htmlHasTextBeyondImages(html: string): boolean {
  if (html.trim() === "") return false;
  const body = parseDetachedHtml(html).body;
  for (const hidden of body.querySelectorAll("style, script, template, noscript, title")) hidden.remove();
  return /[^\s\u200b-\u200d\ufeff]/.test(body.textContent ?? "");
}

/** Every media data URL in the HTML is the `src` of an `<img>` holding an image: the paste handler can turn those into uploads. */
function htmlDataUrlsAreImageSources(html: string): boolean {
  const doc = parseDetachedHtml(html);
  for (const img of doc.querySelectorAll("img")) if (imageDataUrlMime(img.getAttribute("src")) !== null) img.removeAttribute("src");
  return !containsMediaDataUrl(doc.documentElement.outerHTML);
}

export type BlockedTransferReason = "dataUrl" | "textRepresentation" | "unsupportedFile";

/** `"pasteFiles"`: insert the files and ignore the text formats. `"pasteText"`: paste the text formats and ignore the files. */
export type TransferDecision = BlockedTransferReason | "pasteFiles" | "pasteText" | null;

// `vscode-editor-data` is left out: it only uses `text/plain` to build a code block and never carries a media data URL.
const MEDIA_DATA_URL_TEXT_FORMATS = ["text/html", "text/plain", "text/markdown", "blocknote/html"] as const;

/**
 * Hand copy of the first five entries of BlockNote's unexported `acceptedMIMETypes`
 * (`@blocknote/core/src/api/clipboard/fromClipboard/acceptedMIMETypes.ts`), without the trailing
 * `"Files"`. No test catches upstream drift (not in the package exports map): compare against
 * that file when upgrading `@blocknote/core`.
 */
export const TEXT_REPRESENTATION_MIME_TYPES = [
  "vscode-editor-data",
  "blocknote/html",
  "text/markdown",
  "text/html",
  "text/plain",
] as const;

// What a browser's "Copy image", a chat app or a file manager puts next to an image file. The other formats are in-app
// copies, code editors and markdown sources, whose text is the content.
const IMAGE_COMPANION_TYPES: readonly string[] = ["text/html", "text/plain"];

export interface ClassifyOptions {
  /** Paste only: the paste handler uploads image data URLs in `text/html`, so they don't block a transfer without files. */
  uploadHtmlDataImages?: boolean;
}

/**
 * Rules in order, first match wins; `null` = allow:
 * - A media data URL in any scanned text format → `"dataUrl"`, checked before the file rules:
 *   even with a file entry, an embedded data URL makes BlockNote put it in block props.
 *   With `uploadHtmlDataImages` and no file, data URLs that are all `<img>` image sources in `text/html` don't count.
 * - A `File` plus any `TEXT_REPRESENTATION_MIME_TYPES` type: BlockNote's `handleFileInsertion` abandons the file path
 *   when these rank before `"Files"`, so the caller has to drop one side.
 *   - Files all `image/*` with only `text/html`/`text/plain` beside them (#632) → `"pasteText"` when the HTML has text
 *     beyond its images (Word can add a picture of a copied selection as a file), otherwise `"pasteFiles"`.
 *   - Anything else → `"textRepresentation"`.
 * - Files that are all `image/*` (empty `File.type` isn't) or named with an accepted extension → allow: they create
 *   no data URL and go through `uploadFile`, whose pre-check uses the same rule.
 * - Any other file → `"unsupportedFile"`.
 */
export function classifyMediaTransfer(data: DataTransfer | null | undefined, options: ClassifyOptions = {}): TransferDecision {
  if (!data) return null;

  const files = data.files;
  const hasFiles = !!files && files.length > 0;

  for (const format of MEDIA_DATA_URL_TEXT_FORMATS) {
    const text = data.getData(format);
    if (!containsMediaDataUrl(text)) continue;
    if (format === "text/html" && options.uploadHtmlDataImages && !hasFiles && htmlDataUrlsAreImageSources(text)) continue;
    return "dataUrl";
  }

  if (!hasFiles) return null;

  const fileList = Array.from(files as unknown as ArrayLike<File>);
  const types = Array.from(data.types ?? []);
  const textTypes = TEXT_REPRESENTATION_MIME_TYPES.filter((mimeType) => types.includes(mimeType));
  if (textTypes.length > 0) {
    const allImages = fileList.every((file) => file.type.startsWith("image/"));
    if (!allImages || !textTypes.every((type) => IMAGE_COMPANION_TYPES.includes(type))) return "textRepresentation";
    return textTypes.includes("text/html") && htmlHasTextBeyondImages(data.getData("text/html")) ? "pasteText" : "pasteFiles";
  }

  const allAccepted = fileList.every((file) => file.type.startsWith("image/") || uploadCategoryOfName(file.name) !== null);
  return allAccepted ? null : "unsupportedFile";
}
