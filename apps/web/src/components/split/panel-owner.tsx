import { createContext, useContext } from "react";
import { useTranslation } from "react-i18next";
import "@/i18n/split-strings";

/** The title of the note whose view holds the open panel; null outside the compare view, where only one note can own it. */
export const PanelOwnerContext = createContext<string | null>(null);

export function PanelOwnerLabel() {
  const { t } = useTranslation();
  const title = useContext(PanelOwnerContext);
  if (title === null) return null;
  const shown = title.trim() === "" ? t("note.titlePlaceholder") : title;
  const text = t("split.panelFor", { title: shown });
  return (
    <p data-testid="panel-owner" dir="auto" title={text} className="truncate px-3 pt-1 text-xs text-muted-foreground">
      {text}
    </p>
  );
}
