import "@/i18n/share-strings";
import type { TFunction } from "i18next";
import { formatBytes, type ReferenceCopiesDto } from "@knotebook/shared";

export type ReferenceCopyTarget = "group" | "personal";

/** `null` when both counts are 0. `fileBytes` null leaves the size out. */
export function referenceItemsText(t: TFunction, counts: { files: number; links: number; fileBytes: number | null }): string | null {
  const { files, links, fileBytes } = counts;
  const filesText =
    fileBytes === null
      ? t("share.move.references.filesPlain", { count: files })
      : t("share.move.references.files", { count: files, size: formatBytes(fileBytes) });
  const linksText = t("share.move.references.links", { count: links });
  if (files > 0 && links > 0) return t("share.move.references.both", { files: filesText, links: linksText });
  if (files > 0) return filesText;
  return links > 0 ? linksText : null;
}

/** `copies` holds one entry per reply; a file or link that several notes share is counted once. */
export function referenceCopyDone(t: TFunction, target: ReferenceCopyTarget, copies: readonly ReferenceCopiesDto[]): string | undefined {
  const files = new Set(copies.flatMap((copy) => copy.files.map((file) => file.toItemId)));
  const links = new Set(copies.flatMap((copy) => copy.linkItemIds));
  const items = referenceItemsText(t, { files: files.size, links: links.size, fileBytes: null });
  if (items === null) return undefined;
  return target === "group" ? t("share.move.references.doneGroup", { items }) : t("share.move.references.donePersonal", { items });
}
