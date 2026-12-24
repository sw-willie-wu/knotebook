import { useId, useState, type FormEvent } from "react";
import { useTranslation } from "react-i18next";
import { normalizeLinkTitle, normalizeLinkUrl } from "@knotebook/shared";
import { ApiFail } from "@/api/client";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { toast } from "@/components/ui/toast";
import type { ReferencesOwner } from "./owner";

const URL_ERROR_KEY = {
  invalid: "references.addLinkForm.invalid",
  scheme: "references.addLinkForm.scheme",
  credentials: "references.addLinkForm.credentials",
  too_long: "references.addLinkForm.tooLong",
} as const;

export function AddLinkForm({ owner, onClose }: { owner: Pick<ReferencesOwner, "useAddLink">; onClose: () => void }) {
  const { t } = useTranslation();
  const add = owner.useAddLink();
  const [url, setUrl] = useState("");
  const [title, setTitle] = useState("");
  const [error, setError] = useState<string | null>(null);
  const errorId = useId();

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (add.isPending) return;
    const normalized = normalizeLinkUrl(url);
    if (!normalized.ok) {
      setError(t(URL_ERROR_KEY[normalized.reason]));
      return;
    }
    const cleanTitle = normalizeLinkTitle(title);
    if (!cleanTitle.ok) {
      setError(t("references.addLinkForm.titleInvalid"));
      return;
    }
    setError(null);
    add.mutate(
      { url: normalized.url, title: cleanTitle.title },
      {
        onSuccess: (result) => {
          if (result.alreadyReferenced) toast({ title: t("references.linkAlreadyReferenced") });
          else if (!result.created) toast({ title: t("references.linkReused") });
          onClose();
        },
        onError: (err) => {
          setError(err instanceof ApiFail ? t(`errors.${err.code}`, { defaultValue: t("references.addLinkForm.failed") }) : t("references.addLinkForm.failed"));
        },
      },
    );
  };

  return (
    <form onSubmit={submit} noValidate className="mb-2 ml-[34px] mr-3 mt-1 flex flex-col gap-2.5 rounded-lg border border-brand bg-brand-soft p-3">
      <label className="flex flex-col gap-1 text-xs font-semibold">
        {t("references.addLinkForm.url")}
        <Input type="url" autoFocus value={url} onChange={(e) => setUrl(e.target.value)} aria-invalid={error !== null} aria-describedby={error === null ? undefined : errorId} className="h-8 bg-card text-[13px] font-normal group-data-touch/refs:h-11" />
      </label>
      <label className="flex flex-col gap-1 text-xs font-semibold">
        {t("references.addLinkForm.title")}
        <Input type="text" value={title} onChange={(e) => setTitle(e.target.value)} placeholder={t("references.addLinkForm.titlePlaceholder")} className="h-8 bg-card text-[13px] font-normal group-data-touch/refs:h-11" />
      </label>
      <p className="text-[11px] leading-snug text-muted-foreground">{t("references.addLinkForm.help")}</p>
      {error !== null && (
        <p id={errorId} role="alert" className="text-xs text-destructive">
          {error}
        </p>
      )}
      <div className="flex justify-end gap-2">
        <Button type="button" variant="outline" size="sm" className="group-data-touch/refs:h-11" onClick={onClose}>
          {t("references.addLinkForm.cancel")}
        </Button>
        <Button type="submit" size="sm" className="group-data-touch/refs:h-11" disabled={add.isPending}>
          {t("references.addLinkForm.add")}
        </Button>
      </div>
    </form>
  );
}
