import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";

export function ScopeNotice({ onPickNotes, onUseAll }: { onPickNotes: () => void; onUseAll: () => void }) {
  const { t } = useTranslation();
  return (
    <div data-testid="scope-notice" className="mt-2 space-y-2 rounded-lg border border-border px-3 py-2 text-sm">
      <p className="text-muted-foreground">{t("chat.scope.empty")}</p>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" onClick={onPickNotes}>
          {t("chat.composer.notes")}
        </Button>
        <Button type="button" variant="outline" size="sm" onClick={onUseAll}>
          {t("chat.scope.useAll")}
        </Button>
      </div>
    </div>
  );
}
