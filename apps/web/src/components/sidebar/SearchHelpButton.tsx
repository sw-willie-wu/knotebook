import { useRef, useState, type ComponentType } from "react";
import { useTranslation } from "react-i18next";
import { Button } from "@/components/ui/button";
import { CircleInfo } from "@/components/ui/icons";
import { toast } from "@/components/ui/toast";
import { cn } from "@/lib/utils";
import type { SearchHelpProps } from "./SearchHelp";

export function SearchHelpButton({ className, iconClassName }: { className: string; iconClassName: string }) {
  const { t } = useTranslation();
  const buttonRef = useRef<HTMLButtonElement>(null);
  const [open, setOpen] = useState(false);
  const [panel, setPanel] = useState<{ Help: ComponentType<SearchHelpProps> } | null>(null);
  const label = t("sidebar.searchSyntax");
  return (
    <>
      <Button
        ref={buttonRef}
        type="button"
        variant="ghost"
        size="icon"
        aria-label={label}
        title={label}
        aria-haspopup="dialog"
        aria-expanded={open && panel !== null}
        className={cn("shrink-0 text-muted-foreground", className)}
        onClick={() => {
          setOpen(!open);
          if (panel !== null) return;
          // Not `lazy`: an error boundary's message has no room inside the search box.
          import("./SearchHelp").then(
            (m) => setPanel({ Help: m.SearchHelp }),
            () => {
              setOpen(false);
              toast({ title: t("errors.fallback") });
            },
          );
        }}
      >
        <CircleInfo className={iconClassName} />
      </Button>
      {panel !== null && <panel.Help open={open} onOpenChange={setOpen} buttonRef={buttonRef} />}
    </>
  );
}
