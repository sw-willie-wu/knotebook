import { useTranslation } from "react-i18next";
import "@/i18n/split-strings";
import { Button } from "@/components/ui/button";
import { HEADER_ICON_HIT } from "@/components/ui/hit-area";
import { X } from "@/components/ui/icons";
import { cn } from "@/lib/utils";

export function CloseNoteButton({ onClose }: { onClose: (button: Element) => void }) {
  const { t } = useTranslation();
  return (
    <Button
      type="button"
      variant="ghost"
      size="icon"
      className={cn("shrink-0", HEADER_ICON_HIT)}
      aria-label={t("split.close")}
      title={t("split.close")}
      onClick={(event) => onClose(event.currentTarget)}
    >
      <X className="h-4 w-4" aria-hidden />
    </Button>
  );
}
