import "@/i18n/share-strings";
import { useId } from "react";
import { useTranslation } from "react-i18next";
import { MAX_SPACE_LINKS } from "@knotebook/shared";
import type { ReferenceCopy } from "@/api/reference-copy";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { referenceItemsText, type ReferenceCopyTarget } from "@/lib/reference-copy-text";

export function ReferenceCopyOption({
  copy,
  target,
  noteCount,
  disabled,
}: {
  copy: ReferenceCopy;
  target: ReferenceCopyTarget;
  noteCount: number;
  disabled: boolean;
}) {
  const { t } = useTranslation();
  const id = useId();
  const { state, preview, checked } = copy;

  if (state === "loading") {
    return (
      <p role="status" className="text-sm text-muted-foreground">
        {t("share.move.references.loading")}
      </p>
    );
  }
  if (state === "failed") {
    return (
      <div className="flex flex-wrap items-center gap-2 text-sm">
        <p role="alert" className="min-w-0 flex-1 basis-60">
          {t("share.move.references.failed")}
        </p>
        <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={copy.retry}>
          {t("share.move.references.retry")}
        </Button>
      </div>
    );
  }
  if (preview === null) return null;

  const items = referenceItemsText(t, preview);
  if (items === null && preview.unreadable === 0 && preview.notes === 0) return null;

  const group = target === "group";
  const audience = group ? t("share.move.references.audienceGroup", { count: noteCount }) : t("share.move.references.audiencePersonal");
  let blocked: string | null = null;
  if (checked && preview.blocked === "storage") {
    blocked = group ? t("share.move.references.noRoomGroup") : t("share.move.references.noRoomPersonal");
  } else if (checked && preview.blocked === "links") {
    blocked = t("share.move.references.linkLimit", { max: MAX_SPACE_LINKS.toLocaleString("en-US") });
  }

  return (
    <div className="space-y-2 text-sm">
      {items !== null && (
        <div className="flex items-start gap-2">
          <Checkbox
            id={`${id}-box`}
            className="mt-0.5"
            checked={checked}
            disabled={disabled}
            aria-describedby={blocked === null ? `${id}-help` : `${id}-help ${id}-blocked`}
            onCheckedChange={(value) => copy.setChecked(value === true)}
          />
          <div className="min-w-0 space-y-1">
            <label htmlFor={`${id}-box`} className="block cursor-pointer">
              {group ? t("share.move.references.labelGroup", { items }) : t("share.move.references.labelPersonal", { items })}
            </label>
            <p id={`${id}-help`} className="text-muted-foreground">
              {checked ? audience : t("share.move.references.unticked")}
            </p>
            {blocked !== null && (
              <p id={`${id}-blocked`} role="alert" className="text-destructive">
                {blocked}
              </p>
            )}
          </div>
        </div>
      )}
      {preview.unreadable > 0 && (
        <p className="text-muted-foreground">{t("share.move.references.unreadable", { count: preview.unreadable })}</p>
      )}
      {preview.notes > 0 && <p className="text-muted-foreground">{t("share.move.references.notes", { count: preview.notes })}</p>}
    </div>
  );
}
