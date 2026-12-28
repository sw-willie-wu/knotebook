import "@/i18n/file-text-strings";
import type { TFunction } from "i18next";
import { formatBytes, type FileTextStateDto } from "@knotebook/shared";

type FailedReason = Extract<FileTextStateDto, { state: "failed" }>["reason"];

const FAILED_KEYS: Record<Exclude<FailedReason, "too_large">, string> = {
  too_large_before: "fileText.failed.tooLargeBefore",
  encrypted: "fileText.failed.encrypted",
  timeout: "fileText.failed.timeout",
  too_complex: "fileText.failed.tooComplex",
  unreadable: "fileText.failed.unreadable",
  no_text: "fileText.failed.noText",
  other: "fileText.failed.other",
};

/** Not a file still over the limit: its sentence already says why trying again wouldn't help. */
export function canRetryFileText(state: FileTextStateDto | undefined): boolean {
  return state?.state === "partial" || (state?.state === "failed" && state.reason !== "too_large");
}

/** null when the text was read in full: there is nothing to say then. */
export function fileTextSentence(t: TFunction, state: FileTextStateDto): string | null {
  if (state.state === "done") return null;
  if (state.state === "pending") return t("fileText.pending");
  if (state.state === "failed") {
    return state.reason === "too_large" ? t("fileText.failed.tooLarge", { limit: formatBytes(state.limitBytes) }) : t(FAILED_KEYS[state.reason]);
  }
  switch (state.reason) {
    case "pages":
      return state.pageCount === null
        ? t("fileText.partial.pagesUnknownTotal", { read: state.readPages })
        : t("fileText.partial.pages", { read: state.readPages, total: state.pageCount });
    case "length":
      return t("fileText.partial.length");
    case "time":
      return t("fileText.partial.time");
    case "stopped":
      return t("fileText.partial.stopped", { read: state.readPages, total: state.pageCount });
    case "unrecognized":
      return t("fileText.partial.unrecognized", { count: state.unrecognizedPages });
  }
}
