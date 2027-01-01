import { Fragment, useMemo, type RefObject } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogTitle } from "@/components/ui/dialog";
import { FIELD_ICON_HIT } from "@/components/ui/hit-area";
import { X } from "@/components/ui/icons";
import { Popover, PopoverAnchor, PopoverContent } from "@/components/ui/popover";
import "@/i18n/search-help-strings";
import { useIsPhone } from "@/lib/layout-tiers";
import { cn } from "@/lib/utils";

export interface SearchHelpProps {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  buttonRef: RefObject<HTMLButtonElement | null>;
}

const ROWS = ["any", "must", "not", "phrase", "or", "title", "type", "symbol"] as const;

function Syntax() {
  const { t } = useTranslation();
  return (
    <>
      <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-3 gap-y-1">
        {ROWS.map((row) => (
          <Fragment key={row}>
            <dt className="whitespace-nowrap">{t(`searchHelp.${row}.example`)}</dt>
            <dd>{t(`searchHelp.${row}.meaning`)}</dd>
          </Fragment>
        ))}
      </dl>
      <p className="mt-1.5 text-muted-foreground">{t("searchHelp.fullWidth")}</p>
    </>
  );
}

export function SearchHelp({ open, onOpenChange, buttonRef }: SearchHelpProps) {
  const { t } = useTranslation();
  const phone = useIsPhone();
  const title = t("sidebar.searchSyntax");
  const fieldRef = useMemo(
    () => ({ current: { getBoundingClientRect: () => (buttonRef.current?.closest("[data-search-field]") ?? buttonRef.current ?? document.body).getBoundingClientRect() } }),
    [buttonRef],
  );
  const returnFocus = (event: Event) => {
    event.preventDefault();
    buttonRef.current?.focus();
  };
  if (phone) {
    return (
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent aria-describedby={undefined} className="gap-2 text-[13px] leading-5" onCloseAutoFocus={returnFocus}>
          <DialogTitle className="text-base">{title}</DialogTitle>
          <Syntax />
        </DialogContent>
      </Dialog>
    );
  }
  return (
    <Popover open={open} onOpenChange={onOpenChange}>
      <PopoverAnchor virtualRef={fieldRef} />
      <PopoverContent
        align="end"
        collisionPadding={8}
        aria-label={title}
        className="w-(--radix-popover-trigger-width) min-w-72 px-3 pt-2 pb-2.5 text-xs leading-[18px]"
        onCloseAutoFocus={returnFocus}
        onInteractOutside={(event) => {
          // The button's own click closes it; closing here as well would make that click open it again.
          if (buttonRef.current?.contains(event.target as Node)) event.preventDefault();
        }}
      >
        <div className="mb-1 flex items-center justify-between">
          <h2 className="text-[13px] font-semibold">{title}</h2>
          <Button type="button" variant="ghost" size="icon" aria-label={t("searchHelp.close")} className={cn("-mr-1.5 h-6 w-6", FIELD_ICON_HIT)} onClick={() => onOpenChange(false)}>
            <X className="h-3.5 w-3.5" />
          </Button>
        </div>
        <Syntax />
      </PopoverContent>
    </Popover>
  );
}
