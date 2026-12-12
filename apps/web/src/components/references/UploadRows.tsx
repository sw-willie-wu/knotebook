import { useTranslation } from "react-i18next";
import { X } from "@/components/ui/icons";
import type { SpaceFileUploadRow } from "./use-space-file-uploads";

export function UploadRows({ rows, onDismiss }: { rows: SpaceFileUploadRow[]; onDismiss: (rowId: string) => void }) {
  const { t } = useTranslation();
  if (rows.length === 0) return null;
  return (
    <ul aria-label={t("references.upload")} className="m-0 list-none space-y-1 py-1 pl-[34px] pr-2">
      {rows.map((row) => (
        <li key={row.id} className="flex items-center gap-2 text-[13px]">
          <div className="min-w-0 flex-1">
            {row.status === "failed" ? (
              <p role="alert" className="break-words text-destructive">
                {t("references.uploadFailed", { name: row.fileName, reason: row.error ?? "" })}
              </p>
            ) : (
              <>
                <p className="truncate">{row.status === "uploading" ? t("references.uploading", { name: row.fileName }) : t("references.uploadWaiting", { name: row.fileName })}</p>
                <progress className="mt-1 h-1.5 w-full" value={row.loaded} max={Math.max(row.total, 1)} aria-label={row.fileName} />
              </>
            )}
          </div>
          <button
            type="button"
            aria-label={t("references.uploadDismissNamed", { name: row.fileName })}
            title={t("references.uploadDismiss")}
            onClick={() => onDismiss(row.id)}
            className="flex h-[26px] w-[26px] shrink-0 items-center justify-center rounded-md text-muted-foreground hover:bg-accent group-data-touch/refs:h-11 group-data-touch/refs:w-11"
          >
            <X aria-hidden="true" className="h-4 w-4" />
          </button>
        </li>
      ))}
    </ul>
  );
}
