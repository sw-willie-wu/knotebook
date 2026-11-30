import * as Y from "yjs";
import { INLINE_IMAGE_DEFAULT_WIDTH, INLINE_IMAGE_TYPE, SIZE_PX_MIN, YDOC_FRAGMENT, type UploadResponseDto } from "@knotebook/shared";

export type UploadedInlineWrite = "written" | "missing" | "not_image";

function placeholders(doc: Y.Doc, inlineKey: string): Y.XmlElement[] {
  const found: Y.XmlElement[] = [];
  const walk = (node: Y.XmlElement | Y.XmlFragment) => {
    for (const child of node.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName === INLINE_IMAGE_TYPE) {
        if (child.getAttribute("uploadKey") === inlineKey && (child.getAttribute("url") ?? "") === "") found.push(child);
      } else walk(child);
    }
  };
  walk(doc.getXmlFragment(YDOC_FRAGMENT));
  return found;
}

/** Whether `writeUploadedInline` would still find a placeholder waiting for this upload. */
export function uploadInlineWaits(doc: Y.Doc, inlineKey: string): boolean {
  return placeholders(doc, inlineKey).length > 0;
}

/**
 * Finds the placeholder by its upload key, not by the table's block id: the key alone is unique. More than one match comes from undo/redo or
 * an applied version, and all of them get the file.
 */
export function writeUploadedInline(doc: Y.Doc, inlineKey: string, result: UploadResponseDto, name: string, naturalWidth?: number): UploadedInlineWrite {
  const targets = placeholders(doc, inlineKey);
  if (targets.length === 0) return "missing";
  if (result.kind !== "image") return "not_image";
  const small = naturalWidth !== undefined && Number.isFinite(naturalWidth) && naturalWidth > 0 && naturalWidth < INLINE_IMAGE_DEFAULT_WIDTH;
  doc.transact(() => {
    for (const target of targets) {
      target.setAttribute("url", result.url);
      target.setAttribute("name", name);
      target.setAttribute("uploadKey", "");
      // Only while it still has the width it was created with: another client may have changed it meanwhile.
      if (small && Number(target.getAttribute("width")) === INLINE_IMAGE_DEFAULT_WIDTH) {
        target.setAttribute("width", Math.max(SIZE_PX_MIN, Math.round(naturalWidth)) as unknown as string);
      }
    }
  });
  return "written";
}
